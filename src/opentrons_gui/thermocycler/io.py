"""Low-level serial I/O for Opentrons thermocycler modules."""

import asyncio
import re
import threading
from dataclasses import dataclass
from typing import Optional

import serial
from serial.tools import list_ports

KEY_VALUE_PATTERN = re.compile(r"(?P<key>[A-Za-z]+):(?P<value>[^ \t\r\n]+)")

TC_BAUDRATE = 115200
TC_TIMEOUT_SECONDS = 1.0
TC_COMMAND_TERMINATOR = "\r\n"
LID_TARGET_DEFAULT = 105.0
LID_TARGET_MIN = 37.0
LID_TARGET_MAX = 110.0
BLOCK_TARGET_MIN = 0.0
BLOCK_TARGET_MAX = 99.0
MAX_EMPTY_READS = 5


@dataclass
class TemperatureReading:
    """Current and target temperature for a thermocycler channel."""

    current: float
    target: Optional[float]


@dataclass
class PlateTemperatureReading(TemperatureReading):
    """Plate temperature reading including remaining hold time."""

    hold: Optional[float]


@dataclass
class DeviceInfo:
    """Parsed thermocycler device information."""

    model: str
    version: str
    serial: str


def parse_key_values(payload: str) -> dict[str, str]:
    """Parse key/value pairs from thermocycler response payloads."""
    values: dict[str, str] = {}
    for match in KEY_VALUE_PATTERN.finditer(payload):
        values[match.group("key")] = match.group("value")
    return values


def parse_optional_number(value: str) -> Optional[float]:
    """Parse a number or return None if the payload uses 'none'."""
    if value.lower() == "none":
        return None
    return float(value)


def clamp(value: float, minimum: float, maximum: float) -> float:
    """Clamp a numeric value to a min/max range."""
    if value < minimum:
        return minimum
    if value > maximum:
        return maximum
    return value


def list_serial_ports() -> list[str]:
    """Return a sorted list of serial device names available on this host."""
    ports = [port.device for port in list_ports.comports()]
    ports.sort()
    return ports


class ThermocyclerIO:
    """Async-friendly serial interface for thermocycler hardware commands."""

    def __init__(
        self,
        baudrate: int = TC_BAUDRATE,
        timeout_seconds: float = TC_TIMEOUT_SECONDS,
    ) -> None:
        """Initialize connection settings and in-memory transport state."""
        self._baudrate = baudrate
        self._timeout_seconds = timeout_seconds
        self._serial: Optional[serial.Serial] = None
        self._port: Optional[str] = None
        self._command_lock = threading.Lock()

    @property
    def port(self) -> Optional[str]:
        """Return the currently connected serial port."""
        return self._port

    def is_connected(self) -> bool:
        """Return whether the serial transport is open."""
        if self._serial is None:
            return False
        return self._serial.is_open

    async def connect(self, port: str) -> DeviceInfo:
        """Open a serial connection and return device metadata."""
        if self.is_connected():
            await self.disconnect()
        self._serial = await asyncio.to_thread(
            serial.Serial,
            port=port,
            baudrate=self._baudrate,
            timeout=self._timeout_seconds,
            write_timeout=self._timeout_seconds,
        )
        self._port = port
        return await self.get_device_info()

    async def disconnect(self) -> None:
        """Close the active serial connection."""
        if self._serial is None:
            self._port = None
            return
        await asyncio.to_thread(self._serial.close)
        self._serial = None
        self._port = None

    async def open_lid(self) -> None:
        """Open the module lid."""
        await self._send_command("M126")

    async def close_lid(self) -> None:
        """Close the module lid."""
        await self._send_command("M127")

    async def get_lid_status(self) -> str:
        """Read and normalize lid position status."""
        response = await self._send_command("M119")
        data = parse_key_values(response)
        return data["Lid"].lower()

    async def set_lid_temperature(self, temp: Optional[float]) -> float:
        """Set lid target temperature and return the clamped target."""
        target = LID_TARGET_DEFAULT
        if temp is not None:
            target = clamp(temp, LID_TARGET_MIN, LID_TARGET_MAX)
        await self._send_command(f"M140 S{target:.2f}")
        return target

    async def get_lid_temperature(self) -> TemperatureReading:
        """Read lid current/target temperatures."""
        response = await self._send_command("M141")
        data = parse_key_values(response)
        return TemperatureReading(
            current=float(data["C"]),
            target=parse_optional_number(data["T"]),
        )

    async def set_plate_temperature(
        self,
        temp: float,
        hold_time: Optional[float] = None,
        volume: Optional[float] = None,
        ramp_rate: Optional[float] = None,
    ) -> float:
        """Set plate temperature and optional hold/volume/ramp settings."""
        target = clamp(temp, BLOCK_TARGET_MIN, BLOCK_TARGET_MAX)
        if ramp_rate is not None:
            await self._send_command(f"M566 S{ramp_rate:.2f}")
        command = f"M104 S{target:.2f}"
        if hold_time is not None:
            command = f"{command} H{hold_time:.2f}"
        if volume is not None:
            command = f"{command} V{volume:.2f}"
        await self._send_command(command)
        return target

    async def get_plate_temperature(self) -> PlateTemperatureReading:
        """Read plate current/target temperatures and remaining hold time."""
        response = await self._send_command("M105")
        data = parse_key_values(response)
        return PlateTemperatureReading(
            current=float(data["C"]),
            target=parse_optional_number(data["T"]),
            hold=parse_optional_number(data["H"]),
        )

    async def deactivate_all(self) -> None:
        """Deactivate all thermal outputs."""
        await self._send_command("M18")

    async def deactivate_lid(self) -> None:
        """Deactivate lid heating."""
        await self._send_command("M108")

    async def deactivate_block(self) -> None:
        """Deactivate plate heating."""
        await self._send_command("M14")

    async def get_device_info(self) -> DeviceInfo:
        """Read model, firmware version, and serial number from the module."""
        response = await self._send_command("M115")
        data = parse_key_values(response)
        if "model" in data:
            return DeviceInfo(
                model=data["model"],
                version=data["version"],
                serial=data["serial"],
            )
        return DeviceInfo(
            model=data["HW"],
            version=data["FW"],
            serial=data["SerialNo"],
        )

    async def _send_command(self, command: str) -> str:
        """Send one G-code command and return its non-ack response body."""
        return await asyncio.to_thread(self._send_command_blocking, command)

    def _send_command_blocking(self, command: str) -> str:
        """Send one command over serial and block until an ack is received."""
        assert self._serial is not None
        with self._command_lock:
            serial_transport = self._serial
            serial_transport.reset_input_buffer()
            serial_transport.reset_output_buffer()
            payload = f"{command}{TC_COMMAND_TERMINATOR}"
            serial_transport.write(payload.encode("ascii"))
            serial_transport.flush()
            return self._read_response_body(serial_transport)

    def _read_response_body(self, serial_transport: serial.Serial) -> str:
        """Read response lines until an ack marker and return merged payload."""
        lines: list[str] = []
        empty_reads = 0
        while True:
            raw_line = serial_transport.readline()
            if raw_line == b"":
                empty_reads += 1
                if empty_reads > MAX_EMPTY_READS:
                    raise TimeoutError("Timed out while waiting for thermocycler response.")
                continue
            empty_reads = 0
            line = raw_line.decode("utf-8", errors="ignore").strip()
            if line == "":
                continue
            if line.lower() == "ok":
                break
            if line.endswith(" OK"):
                body = line[:-3].strip()
                if body != "":
                    lines.append(body)
                break
            lines.append(line)
        return " ".join(lines)
