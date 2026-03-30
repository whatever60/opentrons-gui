"""Plot helpers for saving module temperature traces to PNG files."""

from pathlib import Path

import matplotlib
import seaborn as sns

matplotlib.use("Agg")
import matplotlib.pyplot as plt


def save_line_plot_png(
    output_path: Path,
    x_seconds: list[float],
    y_primary: list[float],
    y_secondary: list[float] | None,
    primary_label: str,
    secondary_label: str | None,
    title: str,
    y_axis_label: str,
) -> None:
    """Save a seaborn/matplotlib line chart to a PNG file."""
    sns.set_theme(style="whitegrid")
    figure, axis = plt.subplots(figsize=(10, 5))
    sns.lineplot(x=x_seconds, y=y_primary, ax=axis, label=primary_label, linewidth=2.0)
    if y_secondary is not None and secondary_label is not None:
        sns.lineplot(x=x_seconds, y=y_secondary, ax=axis, label=secondary_label, linewidth=2.0)
    axis.set_title(title)
    axis.set_xlabel("Time (seconds)")
    axis.set_ylabel(y_axis_label)
    axis.legend()
    figure.tight_layout()
    figure.savefig(output_path, dpi=150)
    plt.close(figure)
