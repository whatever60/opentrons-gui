"""Application-level thermocycler service for control, execution, and logging."""

import asyncio
import re
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

import serial

from opentrons_gui.logging_dirs import RecentLogDirectoryStore, ensure_directory_path
from opentrons_gui.plots import save_line_plot_png
from opentrons_gui.thermocycler.io import PlateTemperatureReading, TemperatureReading, ThermocyclerIO
from opentrons_gui.thermocycler.protocol import (
    ExecutableStep,
    PCRProtocol,
    default_protocol_text,
    encode_schedule_entries,
    flatten_schedule,
    parse_protocol_yaml,
)

DEFAULT_POLL_INTERVAL_SECONDS = 1.0
LID_MOTION_POLL_PAUSE_SECONDS = 12.0
MAX_TELEMETRY_POINTS = 3600


@dataclass
class TelemetryPoint:
    """One thermocycler telemetry sample."""

    timestamp: float
    block_current: Optional[float]
    block_target: Optional[float]
    block_hold: Optional[float]
    block_ramp_c_per_s: Optional[float]
    lid_current: Optional[float]
    lid_target: Optional[float]
    lid_status: str
    run_status: str
    step_index: int
    step_label: str


@dataclass
class RuntimeState:
    """Mutable runtime state exposed to API/web clients."""

    connected: bool
    port: str
    model: str
    version: str
    serial: str
    block_current: Optional[float]
    block_target: Optional[float]
    block_hold: Optional[float]
    block_ramp_c_per_s: Optional[float]
    lid_current: Optional[float]
    lid_target: Optional[float]
    lid_status: str
    run_status: str
    run_name: str
    run_log_directory: str
    current_step_index: int
    current_step_label: str
    total_steps: int


def sanitize_file_name(name: str, default_extension: str) -> str:
    """Sanitize a user-provided file name for protocol storage."""
    stripped = name.strip()
    assert stripped != ""
    base_name = re.sub(r"[^A-Za-z0-9._-]+", "_", stripped)
    assert "/" not in base_name
    assert "\\" not in base_name
    if not base_name.endswith(default_extension):
        return f"{base_name}{default_extension}"
    return base_name


class ThermocyclerService:
    """High-level orchestration for thermocycler control and protocol runs."""

    def __init__(
        self,
        protocols_dir: Path,
        poll_interval_seconds: float = DEFAULT_POLL_INTERVAL_SECONDS,
    ) -> None:
        """Initialize service state, storage paths, and background containers."""
        self._io = ThermocyclerIO()
        self._recent_dirs = RecentLogDirectoryStore()
        self._protocols_dir = protocols_dir
        self._poll_interval_seconds = poll_interval_seconds
        self._protocols_dir.mkdir(parents=True, exist_ok=True)

        self._state = RuntimeState(
            connected=False,
            port="",
            model="",
            version="",
            serial="",
            block_current=None,
            block_target=None,
            block_hold=None,
            block_ramp_c_per_s=None,
            lid_current=None,
            lid_target=None,
            lid_status="unknown",
            run_status="idle",
            run_name="",
            run_log_directory="",
            current_step_index=0,
            current_step_label="",
            total_steps=0,
        )
        self._telemetry: deque[TelemetryPoint] = deque(maxlen=MAX_TELEMETRY_POINTS)
        self._subscribers: list[asyncio.Queue[dict[str, Any]]] = []
        self._poll_task: Optional[asyncio.Task[None]] = None
        self._run_task: Optional[asyncio.Task[None]] = None
        self._poll_paused = False
        self._poll_pause_until_mono = 0.0
        self._stop_requested = False
        self._log_file = None
        self._plot_times: list[float] = []
        self._plot_block: list[float] = []
        self._plot_lid: list[float] = []
        self._run_start_timestamp: Optional[float] = None
        self._last_block_sample_timestamp: Optional[float] = None

    async def connect(self, port: str) -> RuntimeState:
        """Connect to thermocycler hardware and start periodic polling."""
        device_info = await self._io.connect(port)
        model_text = device_info.model.lower()
        serial_text = device_info.serial.lower()
        if "temp" in model_text or serial_text.startswith("tdv"):
            await self._io.disconnect()
            raise ValueError(
                f"Selected port {port} looks like a Temperature Module, not a Thermocycler."
            )
        self._state.connected = True
        self._state.port = port
        self._state.model = device_info.model
        self._state.version = device_info.version
        self._state.serial = device_info.serial
        if self._poll_task is None:
            self._poll_task = asyncio.create_task(self._poll_loop())
        await self._publish_state()
        return self._state

    async def disconnect(self) -> RuntimeState:
        """Stop active run and disconnect thermocycler hardware."""
        await self.stop_run()
        if self._poll_task is not None:
            self._poll_task.cancel()
            self._poll_task = None
        await self._io.disconnect()
        self._poll_paused = False
        self._poll_pause_until_mono = 0.0
        self._close_log_file()
        self._state.connected = False
        self._state.port = ""
        self._state.block_current = None
        self._state.block_target = None
        self._state.block_hold = None
        self._state.block_ramp_c_per_s = None
        self._state.lid_current = None
        self._state.lid_target = None
        self._state.lid_status = "unknown"
        self._last_block_sample_timestamp = None
        await self._publish_state()
        return self._state

    async def open_lid(self) -> RuntimeState:
        """Open thermocycler lid."""
        self._poll_pause_until_mono = time.monotonic() + LID_MOTION_POLL_PAUSE_SECONDS
        try:
            await self._io.open_lid()
        except (TimeoutError, serial.SerialException):
            pass
        self._state.lid_status = "opening"
        await self._publish_state()
        return self._state

    async def close_lid(self) -> RuntimeState:
        """Close thermocycler lid."""
        self._poll_pause_until_mono = time.monotonic() + LID_MOTION_POLL_PAUSE_SECONDS
        try:
            await self._io.close_lid()
        except (TimeoutError, serial.SerialException):
            pass
        self._state.lid_status = "closing"
        await self._publish_state()
        return self._state

    async def set_lid_temperature(self, temperature: Optional[float]) -> RuntimeState:
        """Set lid temperature target."""
        await self._io.set_lid_temperature(temperature)
        await self._sample_once(write_log=False)
        await self._publish_state()
        return self._state

    async def set_block_temperature(
        self,
        temperature: float,
        hold_seconds: Optional[float],
        volume: Optional[float],
        ramp_rate: Optional[float],
    ) -> RuntimeState:
        """Set block temperature target."""
        await self._io.set_plate_temperature(
            temp=temperature,
            hold_time=hold_seconds,
            volume=volume,
            ramp_rate=ramp_rate,
        )
        await self._sample_once(write_log=False)
        await self._publish_state()
        return self._state

    async def deactivate_all(self) -> RuntimeState:
        """Deactivate lid and block heating."""
        await self._io.deactivate_all()
        await self._sample_once(write_log=False)
        await self._publish_state()
        return self._state

    async def deactivate_lid(self) -> RuntimeState:
        """Deactivate lid heating only."""
        await self._io.deactivate_lid()
        await self._sample_once(write_log=False)
        await self._publish_state()
        return self._state

    async def deactivate_block(self) -> RuntimeState:
        """Deactivate block heating only."""
        await self._io.deactivate_block()
        await self._sample_once(write_log=False)
        await self._publish_state()
        return self._state

    def state_dict(self) -> dict[str, Any]:
        """Return current runtime state as JSON-compatible dictionary."""
        return {
            "connected": self._state.connected,
            "port": self._state.port,
            "model": self._state.model,
            "version": self._state.version,
            "serial": self._state.serial,
            "block_current": self._state.block_current,
            "block_target": self._state.block_target,
            "block_hold": self._state.block_hold,
            "block_ramp_c_per_s": self._state.block_ramp_c_per_s,
            "lid_current": self._state.lid_current,
            "lid_target": self._state.lid_target,
            "lid_status": self._state.lid_status,
            "run_status": self._state.run_status,
            "run_name": self._state.run_name,
            "run_log_directory": self._state.run_log_directory,
            "current_step_index": self._state.current_step_index,
            "current_step_label": self._state.current_step_label,
            "total_steps": self._state.total_steps,
        }

    def telemetry_points(self) -> list[dict[str, Any]]:
        """Return recent telemetry points for chart rendering."""
        points: list[dict[str, Any]] = []
        for point in self._telemetry:
            points.append(
                {
                    "timestamp": point.timestamp,
                    "block_current": point.block_current,
                    "block_target": point.block_target,
                    "block_hold": point.block_hold,
                    "block_ramp_c_per_s": point.block_ramp_c_per_s,
                    "lid_current": point.lid_current,
                    "lid_target": point.lid_target,
                    "lid_status": point.lid_status,
                    "run_status": point.run_status,
                    "step_index": point.step_index,
                    "step_label": point.step_label,
                }
            )
        return points

    async def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        """Create SSE queue subscription for state updates."""
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._subscribers.append(queue)
        await queue.put({"type": "state", "payload": self.state_dict()})
        return queue

    def unsubscribe(self, queue: asyncio.Queue[dict[str, Any]]) -> None:
        """Remove SSE queue subscription."""
        if queue in self._subscribers:
            self._subscribers.remove(queue)

    async def validate_protocol_text(self, protocol_text: str) -> dict[str, Any]:
        """Validate protocol YAML and return parsed summary metadata."""
        protocol = parse_protocol_yaml(protocol_text)
        steps = flatten_schedule(protocol)
        return {
            "name": protocol.metadata.name,
            "description": protocol.metadata.description,
            "author": protocol.metadata.author,
            "version": protocol.metadata.version,
            "lid_temperature": protocol.settings.lid_temperature,
            "volume": protocol.settings.volume,
            "step_count": len(steps),
        }

    async def describe_protocol_text(self, protocol_text: str) -> dict[str, Any]:
        """Parse protocol YAML and return metadata/settings/flattened step details."""
        protocol = parse_protocol_yaml(protocol_text)
        steps = flatten_schedule(protocol)
        serialized_steps: list[dict[str, Any]] = []
        for step in steps:
            serialized_steps.append(
                {
                    "index": step.index,
                    "label": step.label,
                    "temperature": step.temperature,
                    "duration": step.duration,
                    "ramp_rate": step.ramp_rate,
                }
            )
        return {
            "metadata": {
                "name": protocol.metadata.name,
                "description": protocol.metadata.description,
                "author": protocol.metadata.author,
                "version": protocol.metadata.version,
            },
            "settings": {
                "lid_temperature": protocol.settings.lid_temperature,
                "volume": protocol.settings.volume,
            },
            "schedule": encode_schedule_entries(protocol.schedule),
            "steps": serialized_steps,
            "step_count": len(serialized_steps),
        }

    async def start_run(
        self,
        protocol_text: str,
        output_directory: Optional[str],
        confirm_reuse: bool,
    ) -> RuntimeState:
        """Start protocol execution and log outputs to a user-selected directory."""
        assert self._state.connected
        assert self._run_task is None
        protocol = parse_protocol_yaml(protocol_text)
        steps = flatten_schedule(protocol)
        self._close_log_file()
        self._state.run_log_directory = ""
        self._run_start_timestamp = None
        self._plot_times = []
        self._plot_block = []
        self._plot_lid = []
        if output_directory is not None and output_directory.strip() != "":
            log_directory = ensure_directory_path(output_directory)
            if self._recent_dirs.contains(log_directory):
                assert confirm_reuse
            self._recent_dirs.add(log_directory)
            self._open_log_directory(log_directory, protocol_text)
            self._state.run_log_directory = str(log_directory)
        self._state.run_status = "running"
        self._state.run_name = protocol.metadata.name
        self._state.current_step_index = 0
        self._state.current_step_label = ""
        self._state.total_steps = len(steps)
        self._stop_requested = False
        self._run_task = asyncio.create_task(self._run_protocol(protocol, steps))
        await self._publish_state()
        return self._state

    async def stop_run(self) -> RuntimeState:
        """Request stop for active protocol execution."""
        self._stop_requested = True
        if self._run_task is not None:
            await self._run_task
        return self._state

    def list_protocol_files(self) -> list[str]:
        """List saved protocol YAML files."""
        files = [path.name for path in self._protocols_dir.glob("*.y*ml")]
        files.sort()
        return files

    def read_protocol_file(self, file_name: str) -> str:
        """Read one saved protocol file."""
        path = self._protocol_path(file_name)
        with path.open("r", encoding="utf-8") as handle:
            return handle.read()

    def write_protocol_file(self, file_name: str, protocol_text: str) -> str:
        """Write one protocol file and return saved file name."""
        safe_name = sanitize_file_name(file_name, ".yaml")
        path = self._protocol_path(safe_name)
        with path.open("w", encoding="utf-8") as handle:
            handle.write(protocol_text)
        return safe_name

    def protocol_template(self) -> str:
        """Return starter protocol YAML template text."""
        return default_protocol_text()

    async def _poll_loop(self) -> None:
        """Background polling loop for telemetry refresh."""
        while True:
            if (
                self._state.connected
                and not self._poll_paused
                and time.monotonic() >= self._poll_pause_until_mono
            ):
                try:
                    await self._sample_once(write_log=False)
                except Exception:
                    pass
            await asyncio.sleep(self._poll_interval_seconds)

    async def _run_protocol(self, protocol: PCRProtocol, steps: list[ExecutableStep]) -> None:
        """Execute a flattened thermocycler protocol sequence."""
        self._poll_paused = True
        try:
            await self._io.set_lid_temperature(protocol.settings.lid_temperature)
            for step in steps:
                if self._stop_requested:
                    self._state.run_status = "stopped"
                    break
                self._state.current_step_index = step.index
                self._state.current_step_label = step.label
                await self._publish_state()
                hold_time: Optional[float] = None
                if step.duration > 0:
                    hold_time = float(step.duration)
                ramp_rate = None
                ramp_rate_max = False
                if step.ramp_rate == "max":
                    ramp_rate_max = True
                else:
                    ramp_rate = float(step.ramp_rate)
                await self._io.set_plate_temperature(
                    temp=step.temperature,
                    hold_time=hold_time,
                    volume=protocol.settings.volume,
                    ramp_rate=ramp_rate,
                    ramp_rate_max=ramp_rate_max,
                )
                if step.duration == -1:
                    while not self._stop_requested:
                        await self._sample_once(write_log=True)
                        await asyncio.sleep(1.0)
                else:
                    end_time = time.monotonic() + step.duration
                    while time.monotonic() < end_time and not self._stop_requested:
                        await self._sample_once(write_log=True)
                        await asyncio.sleep(1.0)
            if self._state.run_status == "running":
                self._state.run_status = "completed"
            await self._io.deactivate_all()
        finally:
            self._save_run_plot()
            self._poll_paused = False
            self._state.current_step_index = 0
            self._state.current_step_label = ""
            self._state.total_steps = 0
            self._close_log_file()
            self._run_task = None
            await self._publish_state()

    async def _sample_once(self, write_log: bool) -> None:
        """Collect one telemetry sample and update state/log output."""
        timestamp_value = time.time()
        previous_block_current = self._state.block_current
        previous_block_timestamp = self._last_block_sample_timestamp
        plate = await self._io.get_plate_temperature()
        lid = await self._io.get_lid_temperature()
        lid_status = await self._io.get_lid_status()
        self._update_temperatures(plate, lid, lid_status)
        self._update_block_ramp(
            timestamp_value=timestamp_value,
            previous_block_current=previous_block_current,
            previous_block_timestamp=previous_block_timestamp,
        )
        self._append_telemetry(timestamp_value)
        if write_log:
            self._append_log_row()
        await self._publish_state()

    def _update_temperatures(
        self,
        plate: PlateTemperatureReading,
        lid: TemperatureReading,
        lid_status: str,
    ) -> None:
        """Apply latest measured temperatures to runtime state."""
        self._state.block_current = plate.current
        self._state.block_target = plate.target
        self._state.block_hold = plate.hold
        self._state.lid_current = lid.current
        self._state.lid_target = lid.target
        self._state.lid_status = lid_status

    def _append_telemetry(self, timestamp_value: float) -> None:
        """Append current state as one telemetry point."""
        self._telemetry.append(
            TelemetryPoint(
                timestamp=timestamp_value,
                block_current=self._state.block_current,
                block_target=self._state.block_target,
                block_hold=self._state.block_hold,
                block_ramp_c_per_s=self._state.block_ramp_c_per_s,
                lid_current=self._state.lid_current,
                lid_target=self._state.lid_target,
                lid_status=self._state.lid_status,
                run_status=self._state.run_status,
                step_index=self._state.current_step_index,
                step_label=self._state.current_step_label,
            )
        )

    def _update_block_ramp(
        self,
        timestamp_value: float,
        previous_block_current: Optional[float],
        previous_block_timestamp: Optional[float],
    ) -> None:
        """Compute measured block ramp speed from consecutive temperature samples."""
        block_current = self._state.block_current
        if (
            block_current is None
            or previous_block_current is None
            or previous_block_timestamp is None
        ):
            self._state.block_ramp_c_per_s = None
            self._last_block_sample_timestamp = timestamp_value
            return
        elapsed = timestamp_value - previous_block_timestamp
        if elapsed <= 0:
            self._last_block_sample_timestamp = timestamp_value
            return
        self._state.block_ramp_c_per_s = abs(block_current - previous_block_current) / elapsed
        self._last_block_sample_timestamp = timestamp_value

    async def _publish_state(self) -> None:
        """Publish latest state to all subscribers."""
        payload = {"type": "state", "payload": self.state_dict()}
        for subscriber in self._subscribers:
            await subscriber.put(payload)

    def _open_log_directory(self, log_directory: Path, protocol_text: str) -> None:
        """Open fixed-name files in run log directory."""
        self._close_log_file()
        protocol_path = log_directory / "thermocycler_protocol.yaml"
        with protocol_path.open("w", encoding="utf-8") as protocol_file:
            protocol_file.write(protocol_text)
        csv_path = log_directory / "thermocycler_log.csv"
        self._log_file = csv_path.open("w", encoding="utf-8")
        self._log_file.write(
            "timestamp,block_current,block_target,block_hold,block_ramp_c_per_s,lid_current,lid_target,lid_status,run_status,step_index,step_label\n"
        )
        self._log_file.flush()
        self._run_start_timestamp = time.time()
        self._plot_times = []
        self._plot_block = []
        self._plot_lid = []

    def _append_log_row(self) -> None:
        """Append one fixed-format row to thermocycler CSV log."""
        if self._log_file is None:
            return
        timestamp_value = time.time()
        timestamp_text = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(timestamp_value))
        row = (
            f"{timestamp_text},"
            f"{self._state.block_current},"
            f"{self._state.block_target},"
            f"{self._state.block_hold},"
            f"{self._state.block_ramp_c_per_s},"
            f"{self._state.lid_current},"
            f"{self._state.lid_target},"
            f"{self._state.lid_status},"
            f"{self._state.run_status},"
            f"{self._state.current_step_index},"
            f"{self._state.current_step_label}\n"
        )
        self._log_file.write(row)
        self._log_file.flush()
        if self._run_start_timestamp is None:
            self._run_start_timestamp = timestamp_value
        elapsed = timestamp_value - self._run_start_timestamp
        self._plot_times.append(elapsed)
        if self._state.block_current is not None:
            self._plot_block.append(self._state.block_current)
        else:
            self._plot_block.append(float("nan"))
        if self._state.lid_current is not None:
            self._plot_lid.append(self._state.lid_current)
        else:
            self._plot_lid.append(float("nan"))

    def _save_run_plot(self) -> None:
        """Save fixed-name PNG plot for the just-finished run."""
        if self._state.run_log_directory == "":
            return
        if len(self._plot_times) == 0:
            return
        output_path = Path(self._state.run_log_directory) / "thermocycler_temperature_plot.png"
        save_line_plot_png(
            output_path=output_path,
            x_seconds=self._plot_times,
            y_primary=self._plot_block,
            y_secondary=self._plot_lid,
            primary_label="Block",
            secondary_label="Lid",
            title="Thermocycler Temperature Trace",
            y_axis_label="Temperature (C)",
        )

    def _close_log_file(self) -> None:
        """Close active log file if present."""
        if self._log_file is None:
            return
        self._log_file.close()
        self._log_file = None

    def _protocol_path(self, file_name: str) -> Path:
        """Resolve a protocol file name under protocol storage directory."""
        safe_name = sanitize_file_name(file_name, ".yaml")
        return self._protocols_dir / safe_name
