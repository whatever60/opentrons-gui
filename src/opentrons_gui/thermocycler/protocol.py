"""PCR protocol schema, validation, and flattening for thermocycler runs."""

from dataclasses import asdict, dataclass
from typing import Any, Union

import yaml

MAX_RAMP_RATE_TOKEN = "max"
RampRateValue = Union[float, str]


@dataclass
class ProtocolMetadata:
    """Metadata block for a PCR protocol document."""

    name: str
    description: str
    author: str
    version: str


@dataclass
class ProtocolSettings:
    """Global settings that apply to all steps in a run."""

    lid_temperature: float
    volume: float


@dataclass
class ProtocolStep:
    """One temperature hold in the protocol schedule."""

    label: str
    temperature: float
    duration: int
    ramp_rate: RampRateValue


@dataclass
class ProtocolCycle:
    """A repeating block containing multiple schedule entries."""

    repetitions: int
    steps: list["ScheduleEntry"]


ScheduleEntry = Union[ProtocolStep, ProtocolCycle]


@dataclass
class PCRProtocol:
    """Fully parsed PCR protocol object."""

    metadata: ProtocolMetadata
    settings: ProtocolSettings
    schedule: list[ScheduleEntry]


@dataclass
class ExecutableStep:
    """Expanded protocol step ready for runtime execution."""

    index: int
    label: str
    temperature: float
    duration: int
    ramp_rate: RampRateValue


def parse_protocol_yaml(text: str) -> PCRProtocol:
    """Parse protocol YAML text into strongly typed protocol data."""
    raw_data = yaml.safe_load(text)
    assert isinstance(raw_data, dict)
    metadata_block = raw_data["metadata"]
    settings_block = raw_data["settings"]
    schedule_block = raw_data["schedule"]
    assert isinstance(metadata_block, dict)
    assert isinstance(settings_block, dict)
    assert isinstance(schedule_block, list)
    metadata = ProtocolMetadata(
        name=str(metadata_block["name"]),
        description=str(metadata_block["description"]),
        author=str(metadata_block["author"]),
        version=str(metadata_block["version"]),
    )
    settings = ProtocolSettings(
        lid_temperature=float(settings_block["lid_temperature"]),
        volume=float(settings_block["volume"]),
    )
    schedule = parse_schedule_entries(schedule_block)
    return PCRProtocol(metadata=metadata, settings=settings, schedule=schedule)


def parse_schedule_entries(entries: list[Any]) -> list[ScheduleEntry]:
    """Parse top-level schedule entries."""
    parsed_entries: list[ScheduleEntry] = []
    for entry in entries:
        parsed_entries.append(parse_schedule_entry(entry))
    return parsed_entries


def parse_schedule_entry(entry: Any) -> ScheduleEntry:
    """Parse one schedule entry into step or cycle form."""
    assert isinstance(entry, dict)
    entry_type = entry["type"]
    if entry_type == "step":
        label = ""
        if "label" in entry:
            label = str(entry["label"])
        ramp_rate = MAX_RAMP_RATE_TOKEN
        if "ramp_rate" in entry:
            ramp_rate = parse_ramp_rate(entry["ramp_rate"])
        return ProtocolStep(
            label=label,
            temperature=float(entry["temperature"]),
            duration=int(entry["duration"]),
            ramp_rate=ramp_rate,
        )
    assert entry_type == "cycle"
    nested_steps = entry["steps"]
    assert isinstance(nested_steps, list)
    return ProtocolCycle(
        repetitions=int(entry["repetitions"]),
        steps=parse_schedule_entries(nested_steps),
    )


def flatten_schedule(protocol: PCRProtocol) -> list[ExecutableStep]:
    """Expand all cycle blocks into a linear step list."""
    flat_steps: list[ExecutableStep] = []
    append_entries(protocol.schedule, flat_steps)
    return flat_steps


def append_entries(entries: list[ScheduleEntry], destination: list[ExecutableStep]) -> None:
    """Append parsed schedule entries into a flattened destination list."""
    for entry in entries:
        append_entry(entry, destination)


def append_entry(entry: ScheduleEntry, destination: list[ExecutableStep]) -> None:
    """Append one schedule entry into a flattened destination list."""
    if isinstance(entry, ProtocolStep):
        label = entry.label
        if label == "":
            label = f"Step {len(destination) + 1}"
        destination.append(
            ExecutableStep(
                index=len(destination) + 1,
                label=label,
                temperature=entry.temperature,
                duration=entry.duration,
                ramp_rate=entry.ramp_rate,
            )
        )
        return
    for _ in range(entry.repetitions):
        append_entries(entry.steps, destination)


def protocol_to_yaml(protocol: PCRProtocol) -> str:
    """Serialize protocol dataclasses back to readable YAML text."""
    raw_protocol = {
        "metadata": asdict(protocol.metadata),
        "settings": asdict(protocol.settings),
        "schedule": encode_schedule_entries(protocol.schedule),
    }
    return yaml.safe_dump(raw_protocol, sort_keys=False)


def encode_schedule_entries(entries: list[ScheduleEntry]) -> list[dict[str, Any]]:
    """Encode parsed entries back into YAML-compatible dictionaries."""
    encoded_entries: list[dict[str, Any]] = []
    for entry in entries:
        encoded_entries.append(encode_schedule_entry(entry))
    return encoded_entries


def encode_schedule_entry(entry: ScheduleEntry) -> dict[str, Any]:
    """Encode one parsed entry back into YAML-compatible dictionary form."""
    if isinstance(entry, ProtocolStep):
        return {
            "type": "step",
            "label": entry.label,
            "temperature": entry.temperature,
            "duration": entry.duration,
            "ramp_rate": entry.ramp_rate,
        }
    return {
        "type": "cycle",
        "repetitions": entry.repetitions,
        "steps": encode_schedule_entries(entry.steps),
    }


def default_protocol_text() -> str:
    """Return a default starter protocol in YAML form."""
    default_protocol = PCRProtocol(
        metadata=ProtocolMetadata(
            name="Standard 3-Step PCR",
            description="Generic amplification protocol",
            author="opentrons-gui",
            version="v1.0.0",
        ),
        settings=ProtocolSettings(lid_temperature=105.0, volume=20.0),
        schedule=[
            ProtocolStep(
                label="Initial Denaturation",
                temperature=95.0,
                duration=180,
                ramp_rate=MAX_RAMP_RATE_TOKEN,
            ),
            ProtocolCycle(
                repetitions=30,
                steps=[
                    ProtocolStep(
                        label="Denature",
                        temperature=95.0,
                        duration=30,
                        ramp_rate=MAX_RAMP_RATE_TOKEN,
                    ),
                    ProtocolStep(
                        label="Anneal",
                        temperature=55.0,
                        duration=30,
                        ramp_rate=MAX_RAMP_RATE_TOKEN,
                    ),
                    ProtocolStep(
                        label="Extend",
                        temperature=72.0,
                        duration=60,
                        ramp_rate=MAX_RAMP_RATE_TOKEN,
                    ),
                ],
            ),
            ProtocolStep(
                label="Final Extension",
                temperature=72.0,
                duration=300,
                ramp_rate=MAX_RAMP_RATE_TOKEN,
            ),
            ProtocolStep(
                label="Hold",
                temperature=4.0,
                duration=-1,
                ramp_rate=MAX_RAMP_RATE_TOKEN,
            ),
        ],
    )
    return protocol_to_yaml(default_protocol)


def parse_ramp_rate(value: Any) -> RampRateValue:
    """Parse ramp-rate field as positive float or 'max'."""
    if isinstance(value, str):
        stripped = value.strip()
        if stripped.lower() == MAX_RAMP_RATE_TOKEN:
            return MAX_RAMP_RATE_TOKEN
        numeric = float(stripped)
        assert numeric > 0
        return numeric
    numeric = float(value)
    assert numeric > 0
    return numeric
