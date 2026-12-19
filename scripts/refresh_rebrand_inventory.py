#!/usr/bin/env python3
"""Recompute the rebrand inventory's computed column and render its markdown view.

``scripts/check_rebrand_inventory.py`` refuses a CSV whose ``callers`` column disagrees with the
tree: open rename rows list ``path:line`` entries, keep and defer rows a count (D-15), and both
are measured rather than typed. This script is the one writer of that column. It rewrites
``callers`` and nothing else -- never ``status``, ``decision``, ``owner``, ``residue_ok`` or
``scopes`` -- so a refresh can neither close a row, reopen one, nor widen what the done-row
absence check tolerates. Those columns change by a human edit that a reviewer reads.

It also renders ``06.5.10-INVENTORY.md`` beside the CSV, grouped by decision and owner, as a
reading view. The CSV is the authority; the markdown is derived and is overwritten.

No arguments, standard library only, one line of stdout on success.
"""

from __future__ import annotations

import csv
import importlib.util
import io
import sys
from collections.abc import Callable
from pathlib import Path
from types import ModuleType

ROOT = Path(__file__).resolve().parents[1]


def _load_checker() -> ModuleType:
    """Load the checker by path, so the column contract and the scanner live in one place."""
    path = ROOT / "scripts" / "check_rebrand_inventory.py"
    spec = importlib.util.spec_from_file_location("_refresh_check_rebrand_inventory", path)
    if spec is None or spec.loader is None:  # pragma: no cover - defensive
        raise ImportError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


checker = _load_checker()

_DECISION_ORDER = ("rename", "keep", "defer")

# D-10: the agent-facing names the hosted agent rebuild (06.5.11.1) uses as given. Rendered into
# the markdown view so the rebuild reads one table; the notes say where each value comes from.
PINNED_NAMES: tuple[tuple[str, str], ...] = (
    ("MCP server name in tenant configs", "iforge"),
    ("MCP serverInfo.name", "iforge"),
    ("Tool names", "iforge__<tool>"),
    ("Skill", "skills/iforge"),
    ("Manifest key", "iforgeCli"),
    ("Product name in the system prompt", "iforge"),
)
_PINNED_SOURCES: dict[str, str] = {
    "MCP server name in tenant configs": "06.5.7 D-25; row mcp-server-key-and-command",
    "MCP serverInfo.name": "done in 06.5.10-01 (INV-001), backend/app/routes/mcp_bridge.py",
    "Tool names": "composed by the MCP client from the server name; no clawdi prefix exists",
    "Skill": "packages/cli/skills/iforge; persisted key row persisted-skill-key",
    "Manifest key": "replaces clawdiCli (INV-043), persisted in hosted_runtime_states",
    "Product name in the system prompt": "owned by 06.5.11.1, the hosted agent rebuild",
}


def _recomputable(row: dict[str, str]) -> bool:
    """Rows this run can scan: live-state is authored, and an unreadable source is left alone."""
    return row["source"] != "live-state" and checker.source_root(row) is not None


def refresh(
    rows: list[dict[str, str]], grep: Callable[[dict[str, str]], list[str]] | None = None
) -> list[dict[str, str]]:
    """Return the rows sorted by ``row_id`` with ``callers`` recomputed and nothing else changed."""
    scan = grep if grep is not None else checker.git_grep
    refreshed: list[dict[str, str]] = []
    for row in sorted(rows, key=lambda candidate: candidate["row_id"]):
        updated = dict(row)
        if _recomputable(row):
            updated["callers"] = checker.compute_callers(row, scan)
        refreshed.append(updated)
    return refreshed


def _cell(text: str) -> str:
    return text.replace("|", "\\|").replace("\n", " ")


def _caller_summary(row: dict[str, str]) -> str:
    if row["source"] == "live-state":
        return row["callers"]
    if row["decision"] == "rename":
        if row["status"] == "done":
            return "done"
        return f"{len(row['callers'].split())} callers"
    return f"{row['callers']} hits"


def render_markdown(rows: list[dict[str, str]]) -> str:
    """The reading view: a counts table by decision, then one table per decision and owner."""
    groups: dict[tuple[str, str], list[dict[str, str]]] = {}
    for row in rows:
        groups.setdefault((row["decision"], row["owner"]), []).append(row)

    def order(key: tuple[str, str]) -> tuple[int, str]:
        decision, owner = key
        return (_DECISION_ORDER.index(decision), owner)

    lines = [
        "# 06.5.10 rebrand inventory",
        "",
        "Rendered from `06.5.10-INVENTORY.csv`, which is the authority (D-15). Do not edit this",
        "file: `python3 scripts/refresh_rebrand_inventory.py` rewrites it, and",
        "`python3 scripts/check_rebrand_inventory.py` checks the CSV against the tree.",
        "",
        "| decision | owner | rows |",
        "| --- | --- | --- |",
    ]
    for key in sorted(groups, key=order):
        decision, owner = key
        lines.append(f"| {decision} | {owner} | {len(groups[key])} |")
    lines.append(f"| total | | {len(rows)} |")
    lines.append("")
    lines.append("## Pinned agent-facing names (D-10)")
    lines.append("")
    lines.append("| name | value | source |")
    lines.append("| --- | --- | --- |")
    for name, value in PINNED_NAMES:
        lines.append(f"| {name} | `{_cell(value)}` | {_cell(_PINNED_SOURCES[name])} |")
    lines.append("")

    for key in sorted(groups, key=order):
        decision, owner = key
        lines.append(f"### {decision} / {owner}")
        lines.append("")
        lines.append("| row | source | family | token | new name | cutover | status | callers |")
        lines.append("| --- | --- | --- | --- | --- | --- | --- | --- |")
        for row in groups[key]:
            lines.append(
                "| "
                + " | ".join(
                    [
                        row["row_id"],
                        row["source"],
                        _cell(row["family"]),
                        f"`{_cell(row['token'])}`",
                        f"`{_cell(row['new_name'])}`" if row["new_name"] != "-" else "-",
                        row["cutover"],
                        row["status"],
                        _cell(_caller_summary(row)),
                    ]
                )
                + " |"
            )
        lines.append("")
    return "\n".join(lines)


def _write_csv(rows: list[dict[str, str]]) -> str:
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, fieldnames=list(checker.HEADER), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buffer.getvalue()


def main() -> None:
    path = checker.find_inventory()
    if path is None:
        raise SystemExit(
            "rebrand inventory refresh failed: no 06.5.10-INVENTORY.csv under .planning"
        )
    rows = checker.load_rows(path.read_text(encoding="utf-8"))
    refreshed = refresh(rows)
    path.write_text(_write_csv(refreshed), encoding="utf-8")
    path.with_suffix(".md").write_text(render_markdown(refreshed), encoding="utf-8")
    print(f"rebrand inventory refreshed: {len(refreshed)} rows")


if __name__ == "__main__":
    main()
