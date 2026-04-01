"""Low-level serial I/O for Opentrons thermocycler modules."""

import asyncio
import re
import threading
from dataclasses import dataclass
from typing import Optional

import serial
from serial.tools import list_ports

KEY_VALUE_PATTERN = re.compile(r"(?P<key>[A-Za-z]+):(?P<value>[^ \t\r\n]+)")
NUMBER_TOKEN_PATTERN = re.compile(r"^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$")

TC_BAUDRATE = 115200
TC_TIMEOUT_SECONDS = 1.0
TC_COMMAND_TERMINATOR = "\r\n"
LID_TARGET_DEFAULT = 105.0
LID_TARGET_MIN = 37.0
LID_TARGET_MAX = 110.0
BLOCK_TARGET_MIN = 0.0
BLOCK_TARGET_MAX = 99.0
MAX_EMPTY_READS = 5
MAX_PARSE_ATTEMPTS = 3
PARSE_RETRY_DELAY_SECONDS = 0.05
COMMAND_MAX_ATTEMPTS = 4
COMMAND_RETRY_DELAY_SECONDS = 0.4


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
    assert is_number_token(value), f"Invalid numeric token: {value}"
    return float(value)


def is_number_token(value: str) -> bool:
    """Return whether one token is a plain numeric string."""
    return NUMBER_TOKEN_PATTERN.fullmatch(value) is not None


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
        response = ""
        for _ in range(MAX_PARSE_ATTEMPTS):
            response = await self._send_command("M119")
            data = parse_key_values(response)
            if "Lid" in data:
                return data["Lid"].lower()
            await asyncio.sleep(PARSE_RETRY_DELAY_SECONDS)
        raise RuntimeError(f"Invalid M119 response: {response}")

    async def set_lid_temperature(self, temp: Optional[float]) -> float:
        """Set lid target temperature and return the clamped target."""
        target = LID_TARGET_DEFAULT
        if temp is not None:
            target = clamp(temp, LID_TARGET_MIN, LID_TARGET_MAX)
        await self._send_command(f"M140 S{target:.2f}")
        return target

    async def get_lid_temperature(self) -> TemperatureReading:
        """Read lid current/target temperatures."""
        response = ""
        for _ in range(MAX_PARSE_ATTEMPTS):
            response = await self._send_command("M141")
            data = parse_key_values(response)
            if "C" in data and "T" in data and is_number_token(data["C"]):
                if data["T"].lower() == "none" or is_number_token(data["T"]):
                    return TemperatureReading(
                        current=float(data["C"]),
                        target=parse_optional_number(data["T"]),
                    )
            await asyncio.sleep(PARSE_RETRY_DELAY_SECONDS)
        raise RuntimeError(f"Invalid M141 response: {response}")

    async def set_plate_temperature(
        self,
        temp: float,
        hold_time: Optional[float] = None,
        volume: Optional[float] = None,
        ramp_rate: Optional[float] = None,
        ramp_rate_max: bool = False,
    ) -> float:
        """Set plate temperature and optional hold/volume/ramp settings."""
        target = clamp(temp, BLOCK_TARGET_MIN, BLOCK_TARGET_MAX)
        if ramp_rate_max:
            await self._send_command("M566")
        elif ramp_rate is not None:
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
        response = ""
        for _ in range(MAX_PARSE_ATTEMPTS):
            response = await self._send_command("M105")
            data = parse_key_values(response)
            if "C" in data and "T" in data and "H" in data and is_number_token(data["C"]):
                if data["T"].lower() == "none" or is_number_token(data["T"]):
                    if data["H"].lower() == "none" or is_number_token(data["H"]):
                        return PlateTemperatureReading(
                            current=float(data["C"]),
                            target=parse_optional_number(data["T"]),
                            hold=parse_optional_number(data["H"]),
                        )
            await asyncio.sleep(PARSE_RETRY_DELAY_SECONDS)
        raise RuntimeError(f"Invalid M105 response: {response}")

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
        response = ""
        for _ in range(MAX_PARSE_ATTEMPTS):
            response = await self._send_command("M115")
            data = parse_key_values(response)
            if "model" in data and "version" in data and "serial" in data:
                return DeviceInfo(
                    model=data["model"],
                    version=data["version"],
                    serial=data["serial"],
                )
            if "HW" in data and "FW" in data and "SerialNo" in data:
                return DeviceInfo(
                    model=data["HW"],
                    version=data["FW"],
                    serial=data["SerialNo"],
                )
            await asyncio.sleep(PARSE_RETRY_DELAY_SECONDS)
        raise RuntimeError(f"Invalid M115 response: {response}")

    async def _send_command(self, command: str) -> str:
        """Send one G-code command and return its non-ack response body."""
        for attempt in range(COMMAND_MAX_ATTEMPTS):
            try:
                return await asyncio.to_thread(self._send_command_blocking, command)
            except (TimeoutError, serial.SerialException):
                if attempt == COMMAND_MAX_ATTEMPTS - 1:
                    raise
                await asyncio.sleep(COMMAND_RETRY_DELAY_SECONDS)
        raise RuntimeError("Failed to execute command after retries.")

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
