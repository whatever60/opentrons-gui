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
    output_directory: Optional[str] = None
    confirm_reuse: bool = False


class TemperatureModuleStartRequest(BaseModel):
    """Temperature-module start/update request payload."""

    temperature: float
    output_directory: Optional[str] = None
    confirm_reuse: bool = False


class LogDirectoryRequest(BaseModel):
    """Log-directory analysis payload."""

    path: str


def infer_device_type(description: str) -> tuple[str, str]:
    """Infer device type and user-facing hint from passive descriptor text."""
    text = description.lower()
    if (
        "temp_deck" in text
        or "tempdeck" in text
        or "temp deck" in text
        or "temperature module" in text
        or "temperature deck" in text
        or "tdv" in text
    ):
        return ("temperature-module", "temperature module")
    if (
        "thermocycler" in text
        or "serial:tc" in text
        or "serialno:tc" in text
        or "tcv" in text
    ):
        return ("thermocycler", "thermocycler")
    return ("unknown", "unknown")


def serial_by_id_aliases() -> dict[str, str]:
    """Return mapping of resolved tty device path to by-id alias text."""
    alias_lists: dict[str, list[str]] = {}
    for symlink_path in Path("/dev/serial/by-id").glob("*"):
        resolved_device = str(symlink_path.resolve(strict=False))
        if resolved_device not in alias_lists:
            alias_lists[resolved_device] = []
        alias_lists[resolved_device].append(symlink_path.name)
    aliases: dict[str, str] = {}
    for resolved_device in alias_lists:
        names = alias_lists[resolved_device]
        names.sort()
        aliases[resolved_device] = " ".join(names)
    return aliases


def list_serial_ports() -> list[dict[str, str]]:
    """Return sorted available serial ports with inferred device hints."""
    entries = list_ports.comports()
    sorted_entries = sorted(entries, key=lambda value: value.device)
    aliases = serial_by_id_aliases()
    ports: list[dict[str, str]] = []
    for entry in sorted_entries:
        resolved_device = str(Path(entry.device).resolve(strict=False))
        alias_text = ""
        if resolved_device in aliases:
            alias_text = aliases[resolved_device]
        descriptor_text = " ".join(
            [
                str(entry.description),
                str(entry.manufacturer),
                str(entry.product),
                str(entry.interface),
                str(entry.serial_number),
                alias_text,
            ]
        )
        device_type, hint = infer_device_type(descriptor_text)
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
    try:
        import tkinter as tk
        from tkinter import filedialog
    except Exception as exception:
        raise RuntimeError(
            "Folder picker is unavailable in this environment. Please type the folder path manually."
        ) from exception
    root: Optional[tk.Tk] = None
    try:
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        selected = filedialog.askdirectory()
        return selected
    except Exception as exception:
        raise RuntimeError(
            "Folder picker is unavailable in this environment. Please type the folder path manually."
        ) from exception
    finally:
        if root is not None:
            root.destroy()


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
        ports = list_serial_ports()
        thermocycler_state = thermocycler_service.state_dict()
        temperature_module_state = temperature_module_service.state_dict()
        for port_info in ports:
            if thermocycler_state["connected"] and thermocycler_state["port"] == port_info["port"]:
                port_info["device_type"] = "thermocycler"
                port_info["hint"] = "thermocycler"
                port_info["label"] = f"{port_info['port']} (thermocycler)"
            if (
                temperature_module_state["connected"]
                and temperature_module_state["port"] == port_info["port"]
            ):
                port_info["device_type"] = "temperature-module"
                port_info["hint"] = "temperature module"
                port_info["label"] = f"{port_info['port']} (temperature module)"
        return {"ports": ports}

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

    @app.post("/api/thermocycler/manual/deactivate-lid")
    async def thermocycler_deactivate_lid() -> dict[str, object]:
        """Deactivate thermocycler lid heating only."""
        await thermocycler_service.deactivate_lid()
        return {"state": thermocycler_service.state_dict()}

    @app.post("/api/thermocycler/manual/deactivate-block")
    async def thermocycler_deactivate_block() -> dict[str, object]:
        """Deactivate thermocycler block heating only."""
        await thermocycler_service.deactivate_block()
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

    @app.post("/api/thermocycler/protocols/describe")
    async def thermocycler_describe_protocol(
        request: ValidateProtocolRequest,
    ) -> dict[str, object]:
        """Parse thermocycler protocol and return flattened step description."""
        return await thermocycler_service.describe_protocol_text(request.content)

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
