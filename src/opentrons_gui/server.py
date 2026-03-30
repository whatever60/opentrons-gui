"""FastAPI server for thermocycler and temperature-module web control."""

import argparse
from pathlib import Path
from typing import Optional

import serial
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from serial.tools import list_ports

from opentrons_gui.logging_dirs import RecentLogDirectoryStore, analyze_log_directory
from opentrons_gui.temperature_module.service import TemperatureModuleService
from opentrons_gui.thermocycler.service import ThermocyclerService


class ConnectRequest(BaseModel):
    """Connection request model."""

    port: str


class ManualBlockRequest(BaseModel):
    """Manual thermocycler block-control request."""

    temperature: float
    hold_seconds: Optional[float]
    volume: Optional[float]
    ramp_rate: Optional[float]


class ManualLidRequest(BaseModel):
    """Manual thermocycler lid-control request."""

    temperature: Optional[float]


class SaveProtocolRequest(BaseModel):
    """Protocol save payload."""

    content: str


class ValidateProtocolRequest(BaseModel):
    """Protocol validation payload."""

    content: str


class ThermocyclerRunRequest(BaseModel):
    """Thermocycler run request payload."""

    content: str
    output_directory: str
    confirm_reuse: bool = False


class TemperatureModuleStartRequest(BaseModel):
    """Temperature-module start/update request payload."""

    temperature: float
    output_directory: Optional[str] = None
    confirm_reuse: bool = False


class LogDirectoryRequest(BaseModel):
    """Log-directory analysis payload."""

    path: str


SERIAL_PROBE_BAUDRATE = 115200
SERIAL_PROBE_TIMEOUT_SECONDS = 0.25
SERIAL_PROBE_EMPTY_READ_LIMIT = 3
SERIAL_PROBE_LINE_LIMIT = 10
SERIAL_PROBE_COMMAND = b"M115\r\n\r\n"


def read_probe_payload(serial_transport: serial.Serial) -> str:
    """Read probe response lines until ack or timeout threshold."""
    lines: list[str] = []
    empty_reads = 0
    for _ in range(SERIAL_PROBE_LINE_LIMIT):
        raw_line = serial_transport.readline()
        if raw_line == b"":
            empty_reads += 1
            if empty_reads >= SERIAL_PROBE_EMPTY_READ_LIMIT:
                break
            continue
        empty_reads = 0
        line = raw_line.decode("utf-8", errors="ignore").strip()
        if line == "":
            continue
        if line.lower() == "ok":
            break
        lines.append(line)
    return " ".join(lines)


def probe_port_identity(port: str) -> str:
    """Send M115 to one serial port and return raw payload text."""
    serial_transport: Optional[serial.Serial] = None
    try:
        serial_transport = serial.Serial(
            port=port,
            baudrate=SERIAL_PROBE_BAUDRATE,
            timeout=SERIAL_PROBE_TIMEOUT_SECONDS,
            write_timeout=SERIAL_PROBE_TIMEOUT_SECONDS,
        )
        serial_transport.reset_input_buffer()
        serial_transport.reset_output_buffer()
        serial_transport.write(SERIAL_PROBE_COMMAND)
        serial_transport.flush()
        return read_probe_payload(serial_transport)
    except Exception:
        return ""
    finally:
        if serial_transport is not None:
            serial_transport.close()


def infer_device_type(identity_payload: str, description: str) -> tuple[str, str]:
    """Infer device type and user-facing hint from probe payload/description."""
    text = f"{identity_payload} {description}".lower()
    if "temp_deck" in text or "temperature module" in text or "tdv" in text:
        return ("temperature-module", "temperature module")
    if "thermocycler" in text or "serial:tc" in text or "serialno:tc" in text:
        return ("thermocycler", "thermocycler")
    return ("unknown", "unknown")


def list_serial_ports() -> list[dict[str, str]]:
    """Return sorted available serial ports with inferred device hints."""
    entries = list_ports.comports()
    sorted_entries = sorted(entries, key=lambda value: value.device)
    ports: list[dict[str, str]] = []
    for entry in sorted_entries:
        identity_payload = probe_port_identity(entry.device)
        device_type, hint = infer_device_type(identity_payload, entry.description)
        ports.append(
            {
                "port": entry.device,
                "device_type": device_type,
                "hint": hint,
                "label": f"{entry.device} ({hint})",
            }
        )
    return ports


def select_directory_with_dialog() -> str:
    """Open OS folder picker and return selected directory path."""
    import tkinter as tk
    from tkinter import filedialog

    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    selected = filedialog.askdirectory()
    root.destroy()
    return selected


def create_app() -> FastAPI:
    """Create and configure the FastAPI application."""
    app = FastAPI(title="Opentrons Modules Web GUI")
    package_dir = Path(__file__).resolve().parent
    project_root = package_dir.parents[1]
    web_dir = package_dir / "web"
    data_dir = project_root / "data"

    thermocycler_service = ThermocyclerService(protocols_dir=data_dir / "protocols")
    temperature_module_service = TemperatureModuleService()
    recent_store = RecentLogDirectoryStore()

    app.state.thermocycler_service = thermocycler_service
    app.state.temperature_module_service = temperature_module_service
    app.mount("/static", StaticFiles(directory=str(web_dir)), name="static")

    @app.exception_handler(AssertionError)
    async def assertion_error_handler(
        _request: Request, exception: AssertionError
    ) -> JSONResponse:
        """Return user-facing message for assertion validation failures."""
        message = "Request validation failed."
        if len(exception.args) > 0:
            first_argument = str(exception.args[0]).strip()
            if first_argument != "":
                message = first_argument
        return JSONResponse(status_code=400, content={"detail": message})

    @app.exception_handler(serial.SerialException)
    async def serial_error_handler(
        _request: Request, exception: serial.SerialException
    ) -> JSONResponse:
        """Return user-facing serial transport failure details."""
        return JSONResponse(status_code=400, content={"detail": f"Serial error: {exception}"})

    @app.exception_handler(TimeoutError)
    async def timeout_error_handler(_request: Request, exception: TimeoutError) -> JSONResponse:
        """Return user-facing serial timeout details."""
        return JSONResponse(status_code=400, content={"detail": f"Timeout: {exception}"})

    @app.exception_handler(RuntimeError)
    async def runtime_error_handler(_request: Request, exception: RuntimeError) -> JSONResponse:
        """Return user-facing runtime error details."""
        return JSONResponse(status_code=400, content={"detail": str(exception)})

    @app.exception_handler(ValueError)
    async def value_error_handler(_request: Request, exception: ValueError) -> JSONResponse:
        """Return user-facing value error details."""
        return JSONResponse(status_code=400, content={"detail": str(exception)})

    @app.on_event("shutdown")
    async def shutdown_event() -> None:
        """Disconnect hardware on server shutdown."""
        await thermocycler_service.disconnect()
        await temperature_module_service.disconnect()

    @app.get("/")
    async def root_page() -> FileResponse:
        """Serve web GUI index page."""
        return FileResponse(web_dir / "index.html")

    @app.get("/api/state")
    async def get_state() -> dict[str, object]:
        """Return combined state and telemetry for both modules."""
        return {
            "thermocycler_state": thermocycler_service.state_dict(),
            "thermocycler_telemetry": thermocycler_service.telemetry_points(),
            "temperature_module_state": temperature_module_service.state_dict(),
            "temperature_module_telemetry": temperature_module_service.telemetry_points(),
        }

    @app.get("/api/ports")
    async def get_ports() -> dict[str, object]:
        """Return available serial ports."""
        return {"ports": list_serial_ports()}

    @app.post("/api/logs/check-folder")
    async def check_log_folder(request: LogDirectoryRequest) -> dict[str, object]:
        """Validate and inspect folder path reuse metadata."""
        return analyze_log_directory(request.path, recent_store)

    @app.post("/api/logs/select-folder")
    async def select_log_folder() -> dict[str, object]:
        """Invoke OS folder picker and return selected path."""
        selected_path = select_directory_with_dialog()
        return {"path": selected_path}

    @app.post("/api/thermocycler/connect")
    async def thermocycler_connect(request: ConnectRequest) -> dict[str, object]:
        """Connect thermocycler."""
        await thermocycler_service.connect(request.port)
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/disconnect")
    async def thermocycler_disconnect() -> dict[str, object]:
        """Disconnect thermocycler."""
        await thermocycler_service.disconnect()
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/lid/open")
    async def thermocycler_open_lid() -> dict[str, object]:
        """Open thermocycler lid."""
        await thermocycler_service.open_lid()
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/lid/close")
    async def thermocycler_close_lid() -> dict[str, object]:
        """Close thermocycler lid."""
        await thermocycler_service.close_lid()
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/manual/block")
    async def thermocycler_set_block(request: ManualBlockRequest) -> dict[str, object]:
        """Apply manual thermocycler block settings."""
        await thermocycler_service.set_block_temperature(
            temperature=request.temperature,
            hold_seconds=request.hold_seconds,
            volume=request.volume,
            ramp_rate=request.ramp_rate,
        )
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/manual/lid")
    async def thermocycler_set_lid(request: ManualLidRequest) -> dict[str, object]:
        """Apply manual thermocycler lid settings."""
        await thermocycler_service.set_lid_temperature(request.temperature)
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/manual/deactivate")
    async def thermocycler_deactivate() -> dict[str, object]:
        """Deactivate thermocycler heating."""
        await thermocycler_service.deactivate_all()
        return {"state": thermocycler_service.state_dict()}

    @app.get("/api/thermocycler/protocol-template")
    async def thermocycler_protocol_template() -> dict[str, object]:
        """Return thermocycler protocol YAML template."""
        return {"content": thermocycler_service.protocol_template()}

    @app.get("/api/thermocycler/protocols")
    async def thermocycler_list_protocols() -> dict[str, object]:
        """List saved thermocycler protocol files."""
        return {"files": thermocycler_service.list_protocol_files()}

    @app.get("/api/thermocycler/protocols/{file_name}")
    async def thermocycler_read_protocol(file_name: str) -> dict[str, object]:
        """Read one saved thermocycler protocol file."""
        return {"content": thermocycler_service.read_protocol_file(file_name)}

    @app.put("/api/thermocycler/protocols/{file_name}")
    async def thermocycler_save_protocol(
        file_name: str, request: SaveProtocolRequest
    ) -> dict[str, object]:
        """Save thermocycler protocol file."""
        saved_name = thermocycler_service.write_protocol_file(file_name, request.content)
        return {"file_name": saved_name}

    @app.post("/api/thermocycler/protocols/validate")
    async def thermocycler_validate_protocol(
        request: ValidateProtocolRequest,
    ) -> dict[str, object]:
        """Validate thermocycler protocol."""
        return await thermocycler_service.validate_protocol_text(request.content)

    @app.post("/api/thermocycler/run")
    async def thermocycler_run(request: ThermocyclerRunRequest) -> dict[str, object]:
        """Start thermocycler protocol execution."""
        await thermocycler_service.start_run(
            protocol_text=request.content,
            output_directory=request.output_directory,
            confirm_reuse=request.confirm_reuse,
        )
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/run/stop")
    async def thermocycler_stop() -> dict[str, object]:
        """Stop active thermocycler run."""
        await thermocycler_service.stop_run()
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/temperature-module/connect")
    async def temperature_module_connect(request: ConnectRequest) -> dict[str, object]:
        """Connect temperature module."""
        await temperature_module_service.connect(request.port)
        return {"state": temperature_module_service.state_dict()}

    @app.post("/api/temperature-module/disconnect")
    async def temperature_module_disconnect() -> dict[str, object]:
        """Disconnect temperature module."""
        await temperature_module_service.disconnect()
        return {"state": temperature_module_service.state_dict()}

    @app.post("/api/temperature-module/start")
    async def temperature_module_start(
        request: TemperatureModuleStartRequest,
    ) -> dict[str, object]:
        """Start or update temperature-module hold session."""
        await temperature_module_service.start_or_update_session(
            target_temperature=request.temperature,
            output_directory=request.output_directory,
            confirm_reuse=request.confirm_reuse,
        )
        return {"state": temperature_module_service.state_dict()}

    @app.post("/api/temperature-module/stop")
    async def temperature_module_stop() -> dict[str, object]:
        """Stop temperature-module hold session."""
        await temperature_module_service.stop_session()
        return {"state": temperature_module_service.state_dict()}

    return app


def build_parser() -> argparse.ArgumentParser:
    """Build CLI parser for web server command."""
    parser = argparse.ArgumentParser(description="Run the Opentrons modules web GUI.")
    parser.add_argument("--host", default="0.0.0.0", help="Bind host address.")
    parser.add_argument("--port", type=int, default=8000, help="Bind TCP port.")
    parser.add_argument("--reload", action="store_true", help="Enable auto-reload.")
    return parser


def main(argv: Optional[list[str]] = None) -> None:
    """CLI entrypoint to run the FastAPI application."""
    parser = build_parser()
    args = parser.parse_args(argv)
    uvicorn.run(
        "opentrons_gui.server:create_app",
        host=args.host,
        port=args.port,
        factory=True,
        reload=args.reload,
    )
