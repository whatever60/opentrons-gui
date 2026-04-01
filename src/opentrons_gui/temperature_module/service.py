"""Application-level service for temperature-module control, status, and logging."""

import asyncio
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from opentrons_gui.logging_dirs import RecentLogDirectoryStore, ensure_directory_path
from opentrons_gui.plots import save_line_plot_png
from opentrons_gui.temperature_module.io import TemperatureModuleIO

POLL_INTERVAL_SECONDS = 1.0
STATUS_DELTA = 0.7
MAX_TELEMETRY_POINTS = 3600


@dataclass
class RuntimeState:
    """Runtime status exposed by the temperature-module API."""

    connected: bool
    port: str
    model: str
    version: str
    serial: str
    current_temp: Optional[float]
    target_temp: Optional[float]
    control_target_temp: Optional[float]
    status: str
    session_active: bool
    log_directory: str


@dataclass
class TelemetryPoint:
    """One sampled temperature data point with timestamp."""

    timestamp: float
    current_temp: Optional[float]
    target_temp: Optional[float]
    status: str


class TemperatureModuleService:
    """High-level orchestration for temperature-module control and logging."""

    def __init__(self) -> None:
        """Initialize IO layer, runtime state, and background tasks."""
        self._io = TemperatureModuleIO()
        self._recent_dirs = RecentLogDirectoryStore()
        self._state = RuntimeState(
            connected=False,
            port="",
            model="",
            version="",
            serial="",
            current_temp=None,
            target_temp=None,
            control_target_temp=None,
            status="idle",
            session_active=False,
            log_directory="",
        )
        self._telemetry: list[TelemetryPoint] = []
        self._subscribers: list[asyncio.Queue[dict[str, Any]]] = []
        self._poll_task: Optional[asyncio.Task[None]] = None
        self._idle_reference: Optional[float] = None
        self._log_file = None
        self._session_start_timestamp: Optional[float] = None
        self._session_plot_times: list[float] = []
        self._session_plot_temps: list[float] = []

    async def connect(self, port: str) -> RuntimeState:
        """Connect to module and start periodic telemetry polling."""
        info = await self._io.connect(port)
        model_text = info.model.lower()
        serial_text = info.serial.lower()
        if "temp" not in model_text and not serial_text.startswith("tdv"):
            await self._io.disconnect()
            raise ValueError(
                f"Selected port {port} does not look like a Temperature Module device."
            )
        self._state.connected = True
        self._state.port = port
        self._state.model = info.model
        self._state.version = info.version
        self._state.serial = info.serial
        if self._poll_task is None:
            self._poll_task = asyncio.create_task(self._poll_loop())
        await self._publish_state()
        return self._state

    async def disconnect(self) -> RuntimeState:
        """Stop active session and disconnect module transport."""
        if self._state.session_active:
            await self.stop_session()
        if self._poll_task is not None:
            self._poll_task.cancel()
            self._poll_task = None
        await self._io.disconnect()
        self._close_log_file()
        self._state.connected = False
        self._state.port = ""
        self._state.current_temp = None
        self._state.target_temp = None
        self._state.control_target_temp = None
        self._state.status = "idle"
        await self._publish_state()
        return self._state

    async def start_or_update_session(
        self,
        target_temperature: float,
        output_directory: Optional[str],
        confirm_reuse: bool,
    ) -> RuntimeState:
        """Start a new logging session or update target in an active session."""
        assert self._state.connected
        if not self._state.session_active:
            self._close_log_file()
            self._state.log_directory = ""
            if output_directory is not None and output_directory.strip() != "":
                log_dir = ensure_directory_path(output_directory)
                if self._recent_dirs.contains(log_dir):
                    assert confirm_reuse
                self._recent_dirs.add(log_dir)
                self._state.log_directory = str(log_dir)
                self._open_log_file(log_dir / "temperature_module_log.csv")
            self._session_start_timestamp = time.time()
            self._session_plot_times = []
            self._session_plot_temps = []
            self._state.session_active = True
        self._state.control_target_temp = target_temperature
        await self._io.set_temperature(target_temperature)
        await self._sample_once(write_log=self._state.session_active)
        return self._state

    async def stop_session(self) -> RuntimeState:
        """Stop module control session, close logs, and save temperature plot."""
        assert self._state.connected
        await self._io.deactivate()
        await self._sample_once(write_log=self._state.session_active)
        if self._state.session_active:
            self._save_session_plot()
        self._close_log_file()
        self._session_start_timestamp = None
        self._state.session_active = False
        self._state.control_target_temp = None
        await self._publish_state()
        return self._state

    def state_dict(self) -> dict[str, object]:
        """Return current runtime state as JSON-compatible dictionary."""
        return {
            "connected": self._state.connected,
            "port": self._state.port,
            "model": self._state.model,
            "version": self._state.version,
            "serial": self._state.serial,
            "current_temp": self._state.current_temp,
            "target_temp": self._state.target_temp,
            "control_target_temp": self._state.control_target_temp,
            "status": self._state.status,
            "session_active": self._state.session_active,
            "log_directory": self._state.log_directory,
        }

    def telemetry_points(self) -> list[dict[str, object]]:
        """Return sampled telemetry points for front-end plotting."""
        points: list[dict[str, object]] = []
        for point in self._telemetry:
            points.append(
                {
                    "timestamp": point.timestamp,
                    "current_temp": point.current_temp,
                    "target_temp": point.target_temp,
                    "status": point.status,
                }
            )
        return points

    async def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        """Create an SSE queue subscriber for state updates."""
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._subscribers.append(queue)
        await queue.put({"type": "state", "payload": self.state_dict()})
        return queue

    def unsubscribe(self, queue: asyncio.Queue[dict[str, Any]]) -> None:
        """Remove an SSE queue subscriber."""
        if queue in self._subscribers:
            self._subscribers.remove(queue)

    async def _poll_loop(self) -> None:
        """Poll module telemetry continuously while connected."""
        while True:
            if self._state.connected:
                try:
                    await self._sample_once(write_log=self._state.session_active)
                except Exception:
                    pass
            await asyncio.sleep(POLL_INTERVAL_SECONDS)

    async def _sample_once(self, write_log: bool) -> None:
        """Read one temperature sample and update state/log/telemetry."""
        reading = await self._io.get_temperature()
        self._state.current_temp = reading.current
        self._state.target_temp = reading.target
        self._update_status()
        self._telemetry.append(
            TelemetryPoint(
                timestamp=time.time(),
                current_temp=self._state.current_temp,
                target_temp=self._state.target_temp,
                status=self._state.status,
            )
        )
        if len(self._telemetry) > MAX_TELEMETRY_POINTS:
            self._telemetry = self._telemetry[-MAX_TELEMETRY_POINTS:]
        if write_log:
            self._append_log_row()
        await self._publish_state()

    def _update_status(self) -> None:
        """Update status among idle/holding/marching/returning states."""
        assert self._state.current_temp is not None
        target = self._state.target_temp
        current = self._state.current_temp
        if self._idle_reference is None:
            self._idle_reference = current
        if target is None:
            difference = abs(current - self._idle_reference)
            if difference < STATUS_DELTA:
                self._state.status = "idle"
                self._idle_reference = current
            else:
                self._state.status = "returning to idle temp"
            return
        difference = abs(target - current)
        if difference < STATUS_DELTA:
            self._state.status = "holding"
        else:
            self._state.status = "marching towards the set temp"

    async def _publish_state(self) -> None:
        """Push latest state to all SSE subscribers."""
        payload = {"type": "state", "payload": self.state_dict()}
        for queue in self._subscribers:
            await queue.put(payload)

    def _open_log_file(self, file_path: Path) -> None:
        """Open session CSV log with fixed filename and write header."""
        self._close_log_file()
        self._log_file = file_path.open("w", encoding="utf-8")
        self._log_file.write("timestamp,current_temp,target_temp,status\n")
        self._log_file.flush()

    def _append_log_row(self) -> None:
        """Append one telemetry row to active session CSV log."""
        if self._log_file is None:
            return
        assert self._state.current_temp is not None
        timestamp_value = time.time()
        timestamp_text = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(timestamp_value))
        row = f"{timestamp_text},{self._state.current_temp},{self._state.target_temp},{self._state.status}\n"
        self._log_file.write(row)
        self._log_file.flush()
        if self._session_start_timestamp is None:
            self._session_start_timestamp = timestamp_value
        self._session_plot_times.append(timestamp_value - self._session_start_timestamp)
        self._session_plot_temps.append(self._state.current_temp)

    def _save_session_plot(self) -> None:
        """Save temperature trace PNG for the finished session."""
        if self._state.log_directory == "":
            return
        if len(self._session_plot_temps) == 0:
            return
        output_path = Path(self._state.log_directory) / "temperature_module_temperature_plot.png"
        save_line_plot_png(
            output_path=output_path,
            x_seconds=self._session_plot_times,
            y_primary=self._session_plot_temps,
            y_secondary=None,
            primary_label="Temperature Module",
            secondary_label=None,
            title="Temperature Module Session",
            y_axis_label="Temperature (C)",
        )

    def _close_log_file(self) -> None:
        """Close active session CSV log file if open."""
        if self._log_file is None:
            return
        self._log_file.close()
        self._log_file = None
