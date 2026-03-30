"""Command-line probe utility for Opentrons temperature module hardware."""

import argparse
import asyncio
from typing import Optional

from opentrons_gui.temperature_module.io import TemperatureModuleIO


async def run_probe(
    port: str,
    target: float,
    samples: int,
    interval_seconds: float,
) -> None:
    """Run a short live probe on the temperature module."""
    io = TemperatureModuleIO()
    info = await io.connect(port)
    print(f"port={port}")
    print(f"model={info.model}")
    print(f"firmware={info.version}")
    print(f"serial={info.serial}")
    await io.set_temperature(target)
    for sample_index in range(samples):
        await asyncio.sleep(interval_seconds)
        reading = await io.get_temperature()
        print(
            f"sample={sample_index + 1} "
            f"current={reading.current} "
            f"target={reading.target}"
        )
    await io.deactivate()
    await io.disconnect()
    print("probe=done")


def build_parser() -> argparse.ArgumentParser:
    """Build CLI parser for temperature-module probe."""
    parser = argparse.ArgumentParser(description="Probe Opentrons temperature module hardware.")
    parser.add_argument("--port", default="/dev/ttyACM1", help="Serial port path.")
    parser.add_argument("--target", type=float, default=30.0, help="Target temperature in Celsius.")
    parser.add_argument("--samples", type=int, default=10, help="Number of telemetry samples.")
    parser.add_argument("--interval-seconds", type=float, default=1.0, help="Sampling interval.")
    return parser


def main(argv: Optional[list[str]] = None) -> None:
    """CLI entrypoint for temperature-module probe."""
    parser = build_parser()
    args = parser.parse_args(argv)
    asyncio.run(
        run_probe(
            port=args.port,
            target=args.target,
            samples=args.samples,
            interval_seconds=args.interval_seconds,
        )
    )


if __name__ == "__main__":
    main()
