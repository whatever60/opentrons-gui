"""Command-line probe for thermocycler hardware control and telemetry checks."""

import argparse
import asyncio
from typing import Optional

from opentrons_gui.thermocycler.io import ThermocyclerIO


async def run_probe(
    port: str,
    samples: int,
    interval_seconds: float,
    run_test_cycle: bool,
) -> None:
    """Connect to hardware, print telemetry, and optionally run a short cycle."""
    io = ThermocyclerIO()
    device_info = await io.connect(port)
    print(f"port={port}")
    print(f"model={device_info.model}")
    print(f"firmware={device_info.version}")
    print(f"serial={device_info.serial}")
    if run_test_cycle:
        print("test_cycle=starting")
        await io.close_lid()
        await io.set_lid_temperature(40.0)
        await io.set_plate_temperature(temp=30.0, hold_time=12.0, volume=20.0, ramp_rate=None)
    for sample_index in range(samples):
        await asyncio.sleep(interval_seconds)
        plate = await io.get_plate_temperature()
        lid = await io.get_lid_temperature()
        lid_status = await io.get_lid_status()
        print(
            f"sample={sample_index + 1} "
            f"block_current={plate.current} "
            f"block_target={plate.target} "
            f"block_hold={plate.hold} "
            f"lid_current={lid.current} "
            f"lid_target={lid.target} "
            f"lid_status={lid_status}"
        )
    await io.deactivate_all()
    await io.disconnect()
    print("probe=done")


def build_parser() -> argparse.ArgumentParser:
    """Build CLI parser for the probe command."""
    parser = argparse.ArgumentParser(description="Probe Opentrons thermocycler hardware.")
    parser.add_argument("--port", default="/dev/ttyACM0", help="Serial port path.")
    parser.add_argument("--samples", type=int, default=10, help="Number of telemetry samples.")
    parser.add_argument("--interval-seconds", type=float, default=1.0, help="Sampling interval.")
    parser.add_argument(
        "--test-cycle",
        action="store_true",
        help="Run a short hardware cycle before sampling telemetry.",
    )
    return parser


def main(argv: Optional[list[str]] = None) -> None:
    """CLI entrypoint for probing thermocycler hardware."""
    parser = build_parser()
    args = parser.parse_args(argv)
    asyncio.run(
        run_probe(
            port=args.port,
            samples=args.samples,
            interval_seconds=args.interval_seconds,
            run_test_cycle=args.test_cycle,
        )
    )


if __name__ == "__main__":
    main()
