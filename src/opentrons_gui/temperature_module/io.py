"""Low-level serial I/O for the Opentrons temperature module."""

import asyncio
import re
import threading
from dataclasses import dataclass
from typing import Optional

import serial

KEY_VALUE_PATTERN = re.compile(r"(?P<key>[A-Za-z]+):(?P<value>[^ \t\r\n]+)")

TEMP_MODULE_BAUDRATE = 115200
TEMP_MODULE_TIMEOUT_SECONDS = 1.0
TEMP_MODULE_COMMAND_TERMINATOR = "\r\n\r\n"
MAX_EMPTY_READS = 5
MAX_PARSE_ATTEMPTS = 3
PARSE_RETRY_DELAY_SECONDS = 0.05


@dataclass
class TemperatureReading:
    """Current and target temperature reading from the module."""

    current: float
    target: Optional[float]


@dataclass
class DeviceInfo:
    """Parsed device metadata from module responses."""

    model: str
    version: str
    serial: str


def parse_key_values(payload: str) -> dict[str, str]:
    """Parse key/value tokens from a temperature-module response payload."""
    values: dict[str, str] = {}
    for match in KEY_VALUE_PATTERN.finditer(payload):
        values[match.group("key")] = match.group("value")
    return values


def parse_optional_number(value: str) -> Optional[float]:
    """Parse numeric text or return None for 'none' payload values."""
    if value.lower() == "none":
        return None
    return float(value)


class TemperatureModuleIO:
    """Async-friendly serial command interface for the temperature module."""

    def __init__(self) -> None:
        """Initialize serial transport state."""
        self._serial: Optional[serial.Serial] = None
        self._port: Optional[str] = None
        self._command_lock = threading.Lock()

    @property
    def port(self) -> Optional[str]:
        """Return currently connected serial port."""
        return self._port

    def is_connected(self) -> bool:
        """Return whether the module serial transport is open."""
        if self._serial is None:
            return False
        return self._serial.is_open

    async def connect(self, port: str) -> DeviceInfo:
        """Connect to a module over serial and return parsed device info."""
        if self.is_connected():
            await self.disconnect()
        self._serial = await asyncio.to_thread(
            serial.Serial,
            port=port,
            baudrate=TEMP_MODULE_BAUDRATE,
            timeout=TEMP_MODULE_TIMEOUT_SECONDS,
            write_timeout=TEMP_MODULE_TIMEOUT_SECONDS,
        )
        self._port = port
        return await self.get_device_info()

    async def disconnect(self) -> None:
        """Close module serial connection."""
        if self._serial is None:
            self._port = None
            return
        await asyncio.to_thread(self._serial.close)
        self._serial = None
        self._port = None

    async def set_temperature(self, celsius: float) -> None:
        """Set module target temperature."""
        await self._send_command(f"M104 S{celsius:.2f}")

    async def get_temperature(self) -> TemperatureReading:
        """Read current and target temperatures."""
        response = ""
        values: dict[str, str] = {}
        for _ in range(MAX_PARSE_ATTEMPTS):
            response = await self._send_command("M105")
            values = parse_key_values(response)
            if "C" in values and "T" in values:
                return TemperatureReading(
                    current=float(values["C"]),
                    target=parse_optional_number(values["T"]),
                )
            await asyncio.sleep(PARSE_RETRY_DELAY_SECONDS)
        raise RuntimeError(f"Invalid M105 response: {response}")

    async def deactivate(self) -> None:
        """Deactivate module temperature control and fan."""
        await self._send_command("M18")

    async def get_device_info(self) -> DeviceInfo:
        """Read model/firmware/serial metadata from the module."""
        response = ""
        values: dict[str, str] = {}
        for _ in range(MAX_PARSE_ATTEMPTS):
            response = await self._send_command("M115")
            values = parse_key_values(response)
            if "model" in values and "version" in values and "serial" in values:
                return DeviceInfo(
                    model=values["model"],
                    version=values["version"],
                    serial=values["serial"],
                )
            await asyncio.sleep(PARSE_RETRY_DELAY_SECONDS)
        raise RuntimeError(f"Invalid M115 response: {response}")

    async def _send_command(self, command: str) -> str:
        """Send one command and return response payload before ack."""
        return await asyncio.to_thread(self._send_command_blocking, command)

    def _send_command_blocking(self, command: str) -> str:
        """Send one command over serial and block until ack lines are read."""
        assert self._serial is not None
        with self._command_lock:
            serial_transport = self._serial
            serial_transport.reset_input_buffer()
            serial_transport.reset_output_buffer()
            payload = f"{command}{TEMP_MODULE_COMMAND_TERMINATOR}"
            serial_transport.write(payload.encode("ascii"))
            serial_transport.flush()
            return self._read_response_body(serial_transport)

    def _read_response_body(self, serial_transport: serial.Serial) -> str:
        """Read response lines and return merged non-ack payload text."""
        lines: list[str] = []
        empty_reads = 0
        while True:
            raw_line = serial_transport.readline()
            if raw_line == b"":
                empty_reads += 1
                if empty_reads > MAX_EMPTY_READS:
                    raise TimeoutError("Timed out waiting for temperature module response.")
                continue
            empty_reads = 0
            line = raw_line.decode("utf-8", errors="ignore").strip()
            if line == "":
                continue
            if line.lower() == "ok":
                break
            lines.append(line)
        return " ".join(lines)
