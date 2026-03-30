"""Helpers for validated log output directories and reuse confirmation tracking."""

import json
from pathlib import Path

RECENT_DIRS_FILE_NAME = ".opentrons_gui_recent_log_dirs.json"
MAX_RECENT_DIRS = 200


def paths_overlap(first: Path, second: Path) -> bool:
    """Return whether two paths are the same or one is nested in the other."""
    first_path = first.resolve()
    second_path = second.resolve()
    if first_path == second_path:
        return True
    if first_path in second_path.parents:
        return True
    if second_path in first_path.parents:
        return True
    return False


def recent_dirs_file_path() -> Path:
    """Return the per-user file path used to persist recent log directories."""
    return Path.home() / RECENT_DIRS_FILE_NAME


def normalize_directory_path(raw_path: str) -> Path:
    """Normalize a raw directory path to an absolute path without requiring existence."""
    return Path(raw_path).expanduser().resolve()


def ensure_directory_path(raw_path: str) -> Path:
    """Ensure a path is a directory, creating it if needed, and reject file paths."""
    normalized_path = normalize_directory_path(raw_path)
    if normalized_path.exists():
        assert normalized_path.is_dir()
        return normalized_path
    normalized_path.mkdir(parents=True, exist_ok=True)
    return normalized_path


class RecentLogDirectoryStore:
    """Persistent store for recently used log directories."""

    def __init__(self, file_path: Path | None = None) -> None:
        """Initialize the backing file path for recent-directory tracking."""
        if file_path is None:
            file_path = recent_dirs_file_path()
        self._file_path = file_path
        if not self._file_path.exists():
            self._write_paths([])

    def load_paths(self) -> list[str]:
        """Load all tracked directory paths from disk."""
        with self._file_path.open("r", encoding="utf-8") as handle:
            loaded = json.load(handle)
        assert isinstance(loaded, list)
        paths: list[str] = []
        for value in loaded:
            paths.append(str(value))
        return paths

    def contains(self, directory_path: Path) -> bool:
        """Return whether a directory path has been used before."""
        return self.find_overlap(directory_path) is not None

    def find_overlap(self, directory_path: Path) -> Path | None:
        """Return first stored path that overlaps the requested directory."""
        normalized = directory_path.resolve()
        for existing in self.load_paths():
            existing_path = Path(existing)
            if paths_overlap(normalized, existing_path):
                return existing_path
        return None

    def add(self, directory_path: Path) -> None:
        """Add a directory path to the recent list and persist it."""
        normalized = str(directory_path)
        current_paths = self.load_paths()
        filtered_paths: list[str] = []
        for existing in current_paths:
            if existing != normalized:
                filtered_paths.append(existing)
        updated_paths = [normalized] + filtered_paths
        self._write_paths(updated_paths[:MAX_RECENT_DIRS])

    def _write_paths(self, paths: list[str]) -> None:
        """Persist recent paths to disk."""
        with self._file_path.open("w", encoding="utf-8") as handle:
            json.dump(paths, handle, indent=2)


def analyze_log_directory(raw_path: str, store: RecentLogDirectoryStore) -> dict[str, object]:
    """Validate a directory path and return overlap/confirmation metadata."""
    normalized_path = normalize_directory_path(raw_path)
    exists = normalized_path.exists()
    is_file = normalized_path.is_file()
    is_dir = normalized_path.is_dir()
    overlap = store.find_overlap(normalized_path)
    overlap_path = ""
    if overlap is not None:
        overlap_path = str(overlap)
    return {
        "normalized_path": str(normalized_path),
        "exists": exists,
        "is_file": is_file,
        "is_dir": is_dir,
        "overlap_path": overlap_path,
        "requires_confirmation": overlap is not None,
    }
