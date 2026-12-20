#!/usr/bin/env python3
"""Fail closed when the phase 06.5.10 rebrand inventory stops telling the truth.

Phase 06.5.10 re-judges every ``clawdi`` name the tree still carries against the no-aliases rule.
Its output is a machine-readable inventory (D-15): one CSV row per name, each carrying a
decision (rename, keep or defer), an owning phase, a cutover type, and the places that still
use it. The CSV is the authority; ``06.5.10-INVENTORY.md`` is a view rendered from it.

An inventory nobody checks decays into a wish list, so this script is the witness. It asserts
that every row follows the column contract, that each open rename row's ``path:line`` callers
still hold the row's token, and that a row marked ``done`` has its old token gone from the
source tree -- which is what makes flipping a row to done in the same change that lands the
rename (D-18) an honest act rather than a claim.

Structure copied from ``scripts/check_rebrand_carveouts.py``: no arguments, no argparse,
standard library only (so it runs under bare ``python3``), paths resolved from ``ROOT``, a
domain ``RuntimeError`` subclass internally, ``SystemExit`` with a readable message from
``main()``, and exactly one line of stdout on success.

D-22: the CSV lives under ``.planning/``, which the public mirror and the clean test runner do
not carry. With no CSV the script prints ``rebrand inventory: SKIP (no .planning)`` and exits 0,
so CI guards never depend on ``.planning``.

Red and green behaviour is proven by ``backend/tests/test_rebrand_inventory.py``.
"""

from __future__ import annotations

import csv
import fnmatch
import functools
import hashlib
import importlib.util
import io
import os
import re
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType

ROOT = Path(__file__).resolve().parents[1]

SKIP_LINE = "rebrand inventory: SKIP (no .planning)"

# The column contract. Every later plan in the phase reads and writes rows against it, so a
# drift here is a drift in all of them: the header is compared whole, not column by column.
HEADER: tuple[str, ...] = (
    "row_id",
    "source",
    "family",
    "token",
    "match",
    "paths",
    "decision",
    "owner",
    "reason",
    "new_name",
    "cutover",
    "status",
    "scopes",
    "callers",
    "residue_ok",
    "notes",
)

SOURCES: tuple[str, ...] = ("clawdi-fork", "iforge-hosted", "runtime-image", "live-state")
MATCHES: tuple[str, ...] = ("fixed", "regex")
DECISIONS: tuple[str, ...] = ("rename", "keep", "defer")
RENAME_OWNERS: tuple[str, ...] = ("06.5.10", "06.5.9", "06.5.11", "06.5.11.1")
# A phase listed here has closed, so a rename row it owns must be done. The 06.5.10 verification
# found 39 such rows open while every checker was green: the checkers prove a row's callers and a
# done row's absence, never that every rename row got done. A later phase appends itself when it
# closes.
CLOSED_OWNERS: tuple[str, ...] = ("06.5.10",)
DEFER_OWNER = "06.6"
KEEP_OWNER = "-"
# D-08 upstream-owned, D-14 history, D-06 (c) generated. These are the only reasons a name
# survives a re-judging; "it was permanent in 03.1" is not one of them (D-06).
# ``guard`` (06.5.10-03): the literal is quoted by a guard, probe, negative test or data
# migration to detect or remove the old name; it is not a name in use.
KEEP_REASONS: tuple[str, ...] = ("upstream-owned", "history", "generated", "guard")
CUTOVERS: tuple[str, ...] = ("code", "migration", "redelivery", "revoke-reissue", "host-procedure")
STATUSES: tuple[str, ...] = ("open", "done")
NOT_APPLICABLE = "-"

# D-14: history is one keep class and is never scanned or itemized.
HISTORY_EXCLUDES: tuple[str, ...] = (
    ".planning/",
    "CHANGELOG.md",
    "backend/alembic/versions/",
)
# The guards enumerate the names they police, so scanning them would make every done row
# vacuous: the checker's own fixtures would keep the old token "present" forever.
GUARD_EXCLUDES: tuple[str, ...] = (
    "scripts/check_rebrand_*.py",
    "scripts/refresh_rebrand_inventory.py",
    "backend/tests/test_rebrand_*.py",
    "config/rebrand-allowlist.txt",
)

# D-13 completeness. Every ``git grep -Iin clawdi`` hit under these roots, outside history and
# guard paths, must be matched by some row. A pathspec per entry: a directory, or a ``:(glob)``
# root-file pattern (``*`` does not cross ``/`` under ``:(glob)``, so a root file never pulls in a
# subtree). The tracer proved the property on backend/app alone; the list now spans every
# clawdi-fork root plus test-fixtures and the root files that carry the name.
COMPLETENESS_ROOTS: tuple[str, ...] = (
    "backend",
    "packages",
    "apps",
    "scripts",
    "docs",
    "docker",
    "config",
    "deploy",
    ".github",
    "test-fixtures",
    ":(glob)*.md",
    ":(glob)*.yml",
    ":(glob)*.json",
    ":(glob)install.sh",
    ":(glob)llms.txt",
    ":(glob).gitignore",
    ":(glob)bun.lock",
)

# D-19: a schema id is `clawdi.<name>.vN` (the name may carry dots and dashes). Each distinct id
# is its own decision, so each needs exactly one row of one of these families.
SCHEMA_ID = re.compile(r"clawdi(?:\.[A-Za-z][A-Za-z0-9-]*)+\.v[0-9]+")
SCHEMA_FAMILIES: tuple[str, ...] = ("cli-json-id", "runtime-wire-id", "internal-schema-id")

# Which row sources can cover a hit in each scanned tree. Runtime images live in the clawdi-fork
# checkout, so a runtime-image row covers the same tree; live-state rows cover no file.
TREE_SOURCES: dict[str, tuple[str, ...]] = {
    "clawdi-fork": ("clawdi-fork", "runtime-image"),
    "iforge-hosted": ("iforge-hosted",),
}

# The two operator procedures plans 02 and 07 add to iforge-hosted quote the old names on purpose,
# to read live state and to prove it gone, so they are guard paths there (D-14 for that tree).
IFORGE_HOSTED_GUARD_EXCLUDES: tuple[str, ...] = (
    "scripts/rebrand-residue-probe/",
    "scripts/rebrand-cutover/",
    "tests/test_rebrand_residue_probe_runbook.py",
    "tests/test_rebrand_cutover_runbook.py",
    "docs/runbooks/production/rebrand-residue-probe.md",
    "docs/runbooks/production/rebrand-cutover.md",
)

# The labels a live-state row's ``probe:<label>`` may name: the output vocabulary of the read-only
# residue probe (plan 02): one count per cloud-api table, one word per tenant-host leg and one
# per deployed-config check. A label outside this list points at no measurement.
LIVE_STATE_LABELS: tuple[str, ...] = (
    "cli_package_spec_old",
    "runtime_state_jsonb_old",
    "api_keys_old_prefix",
    "channel_marker_old",
    "ai_providers_old_ids",
    "agent_skills_old_key",
    "channel_accounts_telegram",
    "channel_accounts_discord",
    "residue-host:units",
    "residue-host:paths",
    "residue-host:user",
    "residue-host:containers",
    "residue-config:issuer",
    "residue-config:clawdi_env_names",
)
FIRST_UNCOVERED = 5

_EXCLUDE_MAGIC = ":(exclude)"

_ROW_ID = re.compile(r"^INV-\d{3,}$")
_SCOPE_KEY = re.compile(r"^[0-9a-f]{8}$")
_FILE_LINE = re.compile(r"^[^\s:]+:\d+$")
_COUNT = re.compile(r"^\d+$")
_PROBE = re.compile(r"^probe:\S+$")

_HOSTED_ENV = "IFORGE_HOSTED_PATH"
_HOSTED_PROJECT = re.compile(r'^name\s*=\s*"iforge-hosted"\s*$', re.MULTILINE)

Row = dict[str, str]
ReadLine = Callable[[Row, str, int], "str | None"]
Grep = Callable[[Row], list[str]]
# One tree's raw ``path:line:text`` hits, or ``None`` when this run cannot read that tree.
CompletenessGrep = Callable[[str], "list[str] | None"]


class InventoryError(RuntimeError):
    """The inventory breaks its contract, or its claims no longer match the tree."""


@dataclass(frozen=True)
class InventoryResult:
    """What a passing validation established, for the one summary line."""

    skipped: bool = False
    rows: int = 0
    scopes: int = 0
    callers: int = 0
    done: int = 0
    unverified: int = 0
    hits: int = 0
    hosted_skipped: bool = False


def find_inventory() -> Path | None:
    """The phase's inventory CSV, found by glob so no slug literal lives in this script."""
    matches = sorted((ROOT / ".planning" / "phases").glob("06.5.10-*/06.5.10-INVENTORY.csv"))
    return matches[0] if matches else None


def load_rows(text: str) -> list[Row]:
    """Parse the CSV text, refusing a header that differs from ``HEADER``."""
    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    if header is None:
        raise InventoryError("the inventory is empty: it carries no header line")
    expected = list(HEADER)
    for position, name in enumerate(expected):
        found = header[position] if position < len(header) else "<missing>"
        if found != name:
            raise InventoryError(
                f"header column {position + 1} is {found!r}, the contract says {name!r}"
            )
    if len(header) > len(expected):
        raise InventoryError(
            f"header carries an extra column {header[len(expected)]!r} past the contract"
        )
    rows: list[Row] = []
    for number, values in enumerate(reader, start=2):
        if not values:
            continue
        if len(values) != len(expected):
            raise InventoryError(
                f"line {number} has {len(values)} columns, the contract has {len(expected)}"
            )
        rows.append(dict(zip(expected, values, strict=True)))
    return rows


def hosted_root() -> Path | None:
    """The iforge-hosted checkout, only when ``IFORGE_HOSTED_PATH`` really names one."""
    raw = os.environ.get(_HOSTED_ENV, "")
    if not raw:
        return None
    candidate = Path(raw)
    pyproject = candidate / "pyproject.toml"
    if not pyproject.is_file():
        return None
    if _HOSTED_PROJECT.search(pyproject.read_text(encoding="utf-8")) is None:
        return None
    return candidate


def hosted_checkout() -> Path | None:
    """The iforge-hosted checkout for the completeness scan, strictly.

    ``None`` only when ``IFORGE_HOSTED_PATH`` is unset. A path that is set but is not an
    iforge-hosted checkout raises, so a typo or a different repository can never be read as a
    clean tree (T-06.5.10-07).
    """
    raw = os.environ.get(_HOSTED_ENV, "")
    if not raw:
        return None
    root = hosted_root()
    if root is None:
        raise InventoryError(
            f"{_HOSTED_ENV}={raw!r} is not an iforge-hosted checkout "
            '(its pyproject.toml must carry name = "iforge-hosted")'
        )
    return root


def source_root(row: Row) -> Path | None:
    """The tree a row's callers live in, or ``None`` when this run cannot read that source."""
    source = row["source"]
    if source in ("clawdi-fork", "runtime-image"):
        return ROOT
    if source == "iforge-hosted":
        return hosted_root()
    return None


def _is_verifiable(row: Row) -> bool:
    return row["source"] != "live-state" and source_root(row) is not None


def _fail(row: Row, message: str) -> InventoryError:
    return InventoryError(f"{row['row_id']}: {message}")


def _check_closed_owner(row: Row) -> None:
    """A rename row owned by a closed phase must be done: the phase can no longer land it."""
    if row["decision"] != "rename" or row["owner"] not in CLOSED_OWNERS:
        return
    if row["status"] != "done":
        raise _fail(
            row,
            f"rename row is {row['status']} but its owner {row['owner']} is closed "
            f"(CLOSED_OWNERS); land the rename and mark the row done, or re-own the row to an "
            "open phase with a reason in its notes",
        )


def _split(value: str) -> list[str]:
    return value.split()


def _check_choice(row: Row, column: str, allowed: tuple[str, ...]) -> None:
    if row[column] not in allowed:
        raise _fail(row, f"{column} {row[column]!r} is not one of {', '.join(allowed)}")


def validate_row(row: Row) -> None:
    """Assert one row follows the column contract."""
    if not _ROW_ID.match(row["row_id"]):
        raise InventoryError(f"row_id {row['row_id']!r} is not INV-NNN")
    _check_choice(row, "source", SOURCES)
    _check_choice(row, "match", MATCHES)
    _check_choice(row, "decision", DECISIONS)
    if not row["token"]:
        raise _fail(row, "token is empty")
    if row["match"] == "regex":
        try:
            re.compile(row["token"])
        except re.error as error:
            raise _fail(row, f"token is not a valid regex: {error}") from error

    decision = row["decision"]
    if decision == "rename":
        _check_choice(row, "owner", RENAME_OWNERS)
        if not row["new_name"]:
            raise _fail(row, "new_name is empty on a rename row (D-16)")
        _check_choice(row, "cutover", CUTOVERS)
        _check_choice(row, "status", STATUSES)
    elif decision == "keep":
        _check_choice(row, "owner", (KEEP_OWNER,))
        _check_choice(row, "reason", KEEP_REASONS)
        _check_choice(row, "cutover", (NOT_APPLICABLE,))
        _check_choice(row, "status", (NOT_APPLICABLE,))
    else:
        _check_choice(row, "owner", (DEFER_OWNER,))
        if not row["reason"].strip():
            raise _fail(row, "reason is empty on a defer row")
        _check_choice(row, "cutover", (NOT_APPLICABLE,))
        _check_choice(row, "status", (NOT_APPLICABLE,))

    for key in _split(row["scopes"]):
        if not _SCOPE_KEY.match(key):
            raise _fail(row, f"scopes entry {key!r} is not an 8-hex scope key")
    _validate_callers_shape(row)


def _validate_callers_shape(row: Row) -> None:
    entries = _split(row["callers"])
    if row["source"] == "live-state":
        if not entries:
            raise _fail(row, "callers is empty on a live-state row (expect probe:<label>)")
        for entry in entries:
            if not _PROBE.match(entry):
                raise _fail(row, f"callers entry {entry!r} is not probe:<label>")
            if entry[len("probe:") :] not in LIVE_STATE_LABELS:
                raise _fail(
                    row,
                    f"callers entry {entry!r} names a label outside the residue probe "
                    f"vocabulary ({', '.join(LIVE_STATE_LABELS)})",
                )
        return
    if row["decision"] == "rename":
        if row["status"] == "done":
            if entries:
                raise _fail(row, "callers must be blank on a done row")
            return
        for entry in entries:
            if not _FILE_LINE.match(entry):
                raise _fail(row, f"callers entry {entry!r} is not path:line")
        return
    if not _COUNT.match(row["callers"]):
        raise _fail(row, f"callers {row['callers']!r} is not a count on a {row['decision']} row")


def holds_token(row: Row, text: str) -> bool:
    """Whether ``text`` carries the row's token, case-sensitively (``-i`` is never implied)."""
    if row["match"] == "regex":
        return re.search(row["token"], text) is not None
    return row["token"] in text


def _pathspec_excludes(row: Row) -> list[str]:
    return [f":(exclude){path}" for path in (*HISTORY_EXCLUDES, *GUARD_EXCLUDES)] + [
        f":(exclude){path}" for path in _split(row["residue_ok"])
    ]


def git_grep(row: Row) -> list[str]:
    """Every ``path:line:text`` hit for the row's token in its source tree and paths.

    ``git grep`` exits 1 when it matches nothing, which is the state a done row is driving
    towards, so exit 1 maps to an empty result. Any other non-zero exit is git failing, and
    reading a broken git as a clean tree is the silent pass this guard exists to prevent.
    Arguments are a list, never a shell string, and the token follows ``-e`` so a token that
    starts with a dash cannot be read as a flag (T-06.5.10-01).
    """
    root = source_root(row)
    if root is None:
        return []
    flag = "-P" if row["match"] == "regex" else "-F"
    positive = [path for path in _split(row["paths"]) if not path.startswith(":(exclude)")] or ["."]
    negative = [path for path in _split(row["paths"]) if path.startswith(":(exclude)")]
    command = [
        "git",
        "grep",
        "-In",
        "--untracked",
        flag,
        "-e",
        row["token"],
        "--",
        *positive,
        *negative,
        *_pathspec_excludes(row),
    ]
    completed = subprocess.run(command, cwd=root, capture_output=True, text=True, check=False)
    if completed.returncode == 1:
        return []
    if completed.returncode != 0:
        raise _fail(row, f"git grep failed: {completed.stderr.strip()}")
    return [line for line in completed.stdout.splitlines() if line]


@functools.lru_cache(maxsize=512)
def _file_lines(path: Path) -> tuple[str, ...] | None:
    if not path.is_file():
        return None
    return tuple(path.read_text(encoding="utf-8", errors="replace").splitlines())


def read_source_line(row: Row, path: str, lineno: int) -> str | None:
    """The text of ``path:lineno`` in the row's source tree, or ``None`` when it is gone."""
    root = source_root(row)
    if root is None:
        return None
    lines = _file_lines(root / path)
    if lines is None or lineno < 1 or lineno > len(lines):
        return None
    return lines[lineno - 1]


def _is_history_or_guard(path: str) -> bool:
    for prefix in HISTORY_EXCLUDES:
        if prefix.endswith("/"):
            if path.startswith(prefix):
                return True
        elif path == prefix:
            return True
    return any(fnmatch.fnmatch(path, pattern) for pattern in GUARD_EXCLUDES)


def _under(path: str, allowed: list[str]) -> bool:
    return any(
        path == entry.rstrip("/") or path.startswith(entry.rstrip("/") + "/") for entry in allowed
    )


def live_hits(row: Row, grep: Grep) -> list[str]:
    """The hits that count: history, guard files and the row's ``residue_ok`` paths dropped."""
    allowed = _split(row["residue_ok"])
    kept: list[str] = []
    for hit in grep(row):
        path = hit.split(":", 1)[0]
        if _is_history_or_guard(path) or _under(path, allowed):
            continue
        kept.append(hit)
    return kept


def scope_key(scope: str) -> str:
    """The 8-hex key of an allowlist scope heading.

    A key rather than the heading itself, because editing the heading's prose must not orphan
    the row that decided it.
    """
    return hashlib.sha1(scope.encode()).hexdigest()[:8]


def _load_residual() -> ModuleType:
    """Load ``check_rebrand_residual`` by path: the allowlist grammar is parsed in one place."""
    path = ROOT / "scripts" / "check_rebrand_residual.py"
    spec = importlib.util.spec_from_file_location("_inventory_check_rebrand_residual", path)
    if spec is None or spec.loader is None:  # pragma: no cover - defensive
        raise InventoryError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def allowlist_scopes(allowlist_text: str) -> dict[str, str]:
    """Map each scope key to its heading, in the allowlist's own parse of the file."""
    residual = _load_residual()
    scopes: dict[str, str] = {}
    for scope, *_rest in residual.classify_entries(allowlist_text):
        scopes.setdefault(scope_key(scope), scope)
    return scopes


def _map_scopes(rows: list[Row], allowlist_text: str) -> int:
    """Every allowlist scope maps to a row, and every row's scope key still exists."""
    scopes = allowlist_scopes(allowlist_text)
    mapped: set[str] = set()
    for row in rows:
        for key in _split(row["scopes"]):
            if key not in scopes:
                raise _fail(row, f"scopes names {key}, which no allowlist scope derives to")
            mapped.add(key)
    unmapped = [key for key in scopes if key not in mapped]
    if unmapped:
        listing = "; ".join(f"{key} {scopes[key]!r}" for key in unmapped[:5])
        raise InventoryError(f"{len(unmapped)} allowlist scopes have no inventory row: {listing}")
    return len(mapped)


def _caller_sort_key(entry: str) -> tuple[str, int]:
    path, _, line = entry.rpartition(":")
    return (path, int(line))


def compute_callers(row: Row, grep: Grep) -> str:
    """The ``callers`` cell a fresh scan produces for ``row``.

    Open rename rows list ``path:line`` entries, keep and defer rows a count. Done rows are
    blank by contract and live-state rows are authored, so neither is recomputed.
    """
    if row["source"] == "live-state":
        return row["callers"]
    if row["decision"] == "rename":
        if row["status"] == "done":
            return ""
        hits = live_hits(row, grep)
        entries = {":".join(hit.split(":", 2)[:2]) for hit in hits}
        return " ".join(sorted(entries, key=_caller_sort_key))
    return str(len(live_hits(row, grep)))


def _check_computed(row: Row, grep: Grep) -> None:
    """The stored callers column must equal what a scan finds now (keep, defer, open rename)."""
    expected = compute_callers(row, grep)
    if expected == row["callers"]:
        return
    if row["decision"] == "rename":
        stored = set(_split(row["callers"]))
        found = set(_split(expected))
        raise _fail(
            row,
            f"callers are stale ({len(stored - found)} gone, {len(found - stored)} new): "
            "run scripts/refresh_rebrand_inventory.py",
        )
    raise _fail(
        row,
        f"stored count {row['callers']} but a scan finds {expected}: "
        "run scripts/refresh_rebrand_inventory.py",
    )


def _paths_match(entries: list[str], path: str) -> bool:
    """Whether ``path`` is in a row's ``paths``: a prefix or a glob, minus ``:(exclude)`` entries.

    Mirrors how ``git grep`` reads the same cell as pathspecs: a plain entry is a file or a
    directory prefix, an entry holding ``*`` is a glob whose ``*`` crosses ``/``, ``.`` or an
    empty cell is the whole tree, and an exclude entry removes paths a positive entry admitted.
    """

    def one(entry: str) -> bool:
        if entry in ("", "."):
            return True
        if "*" in entry:
            return fnmatch.fnmatchcase(path, entry)
        prefix = entry.rstrip("/")
        return path == prefix or path.startswith(prefix + "/")

    positive = [entry for entry in entries if not entry.startswith(_EXCLUDE_MAGIC)]
    negative = [
        entry[len(_EXCLUDE_MAGIC) :] for entry in entries if entry.startswith(_EXCLUDE_MAGIC)
    ]
    if any(one(entry) for entry in negative):
        return False
    return not positive or any(one(entry) for entry in positive)


def row_covers(row: Row, path: str, text: str) -> bool:
    """Whether ``row`` accounts for the hit ``path`` / ``text`` (a line found with ``-i``).

    The row's token is read as written: ``fixed`` is a substring test and ``regex`` is
    ``re.search`` with its flags inside the pattern, so a row spelled ``clawdi_x`` does not
    cover ``CLAWDI_X`` (D-13: a row must name what is really there).
    """
    if row["source"] == "live-state":
        return False
    return _paths_match(_split(row["paths"]), path) and holds_token(row, text)


def collect_hits(tree: str) -> list[str] | None:
    """Every ``path:line:text`` hit of ``clawdi`` (any case) in one tree, history and guards out.

    ``git grep`` exits 1 when nothing matches; any other non-zero exit is git failing, which is
    never read as a clean tree. A tree this run cannot read (``iforge-hosted`` without its
    checkout) returns ``None`` so the caller can count it as skipped.
    """
    if tree == "clawdi-fork":
        root = ROOT
        roots = list(COMPLETENESS_ROOTS)
        excluded = (*HISTORY_EXCLUDES, *GUARD_EXCLUDES)
    elif tree == "iforge-hosted":
        hosted = hosted_checkout()
        if hosted is None:
            return None
        root = hosted
        roots = ["."]
        excluded = IFORGE_HOSTED_GUARD_EXCLUDES
    else:
        return None
    excludes = [f"{_EXCLUDE_MAGIC}{path}" for path in excluded]
    command = ["git", "grep", "-Iin", "--untracked", "-e", "clawdi", "--", *roots, *excludes]
    completed = subprocess.run(command, cwd=root, capture_output=True, text=True, check=False)
    if completed.returncode == 1:
        return []
    if completed.returncode != 0:
        raise InventoryError(f"completeness git grep failed in {tree}: {completed.stderr.strip()}")
    return [line for line in completed.stdout.splitlines() if line]


def check_schema_ids(rows: list[Row], hits_for: CompletenessGrep) -> int:
    """Fail unless every distinct schema id in the tree has exactly one row; return the id count.

    D-19 decides per id, so a family row that merely pattern-matches ids is not enough: the
    token of exactly one row in ``SCHEMA_FAMILIES`` must equal the id. The check runs from the
    tree to the rows only, because a row flipped to done has, by design, no id left to find.
    """
    hits = hits_for("clawdi-fork")
    if hits is None:
        return 0
    ids: set[str] = set()
    for hit in hits:
        path, _, rest = hit.partition(":")
        if _is_history_or_guard(path):
            continue
        _, _, text = rest.partition(":")
        ids.update(match.group(0) for match in SCHEMA_ID.finditer(text))
    owners: dict[str, list[str]] = {}
    for row in rows:
        if row["family"] in SCHEMA_FAMILIES:
            owners.setdefault(row["token"], []).append(row["row_id"])
    missing = sorted(schema_id for schema_id in ids if schema_id not in owners)
    if missing:
        raise InventoryError(
            f"{len(missing)} schema ids have no row of family {'/'.join(SCHEMA_FAMILIES)} "
            f"(first {min(FIRST_UNCOVERED, len(missing))}: {', '.join(missing[:FIRST_UNCOVERED])})"
        )
    for schema_id in sorted(ids):
        if len(owners[schema_id]) != 1:
            raise InventoryError(
                f"every schema id needs exactly one row: {schema_id} has "
                f"{len(owners[schema_id])} ({', '.join(owners[schema_id])})"
            )
    return len(ids)


def _is_guard_path(tree: str, path: str) -> bool:
    if tree == "iforge-hosted":
        return any(
            path.startswith(entry) if entry.endswith("/") else path == entry
            for entry in IFORGE_HOSTED_GUARD_EXCLUDES
        )
    return _is_history_or_guard(path)


def check_completeness(rows: list[Row], hits_for: CompletenessGrep) -> tuple[int, bool]:
    """Fail when a hit in a completeness tree is matched by no row.

    Returns the hits checked and whether the iforge-hosted tree had to be skipped because this
    run has no checkout of it (the summary line says so, so a skip is never silent).
    """
    checked = 0
    hosted_skipped = False
    for tree, sources in TREE_SOURCES.items():
        hits = hits_for(tree)
        if hits is None:
            hosted_skipped = hosted_skipped or tree == "iforge-hosted"
            continue
        candidates = [row for row in rows if row["source"] in sources]
        uncovered: list[str] = []
        for hit in hits:
            path, _, rest = hit.partition(":")
            lineno, _, text = rest.partition(":")
            if _is_guard_path(tree, path):
                continue
            checked += 1
            if not any(row_covers(row, path, text) for row in candidates):
                uncovered.append(f"{path}:{lineno}")
        if uncovered:
            listing = ", ".join(uncovered[:FIRST_UNCOVERED])
            raise InventoryError(
                f"{len(uncovered)} {tree} hits of clawdi have no inventory row "
                f"(first {min(FIRST_UNCOVERED, len(uncovered))}: {listing}): "
                "add a row whose paths and token match the line (D-13)"
            )
    return checked, hosted_skipped


def validate_inventory(
    rows: list[Row] | None = None,
    allowlist_text: str | None = None,
    read_line: ReadLine | None = None,
    grep: Grep | None = None,
    csv_path: Path | None = None,
    completeness_hits: CompletenessGrep | None = None,
) -> InventoryResult:
    """Validate the inventory and return what was established.

    ``rows`` and the ``read_line`` / ``grep`` seams are injected by tests, so a red case never
    writes a corrupted inventory or a corrupted source file to disk. With ``rows`` omitted the
    CSV is read from ``csv_path`` or found under ``.planning``; an absent CSV is a skip.
    ``completeness_hits`` is the seam for the D-13 property: rows loaded from the CSV are always
    checked against the real tree, injected rows only when a test hands in hits.
    """
    from_csv = rows is None
    if rows is None:
        path = csv_path if csv_path is not None else find_inventory()
        if path is None or not path.is_file():
            return InventoryResult(skipped=True)
        rows = load_rows(path.read_text(encoding="utf-8"))

    reader = read_line if read_line is not None else read_source_line
    scanner = grep if grep is not None else git_grep

    seen: set[str] = set()
    for row in rows:
        validate_row(row)
        _check_closed_owner(row)
        if row["row_id"] in seen:
            raise _fail(row, "row_id is duplicated")
        seen.add(row["row_id"])

    # Rows loaded from the CSV are mapped against the real allowlist. Injected rows are mapped
    # only when a test hands in allowlist text, so a case about one column stays about it.
    if allowlist_text is None and from_csv:
        allowlist_text = (ROOT / "config" / "rebrand-allowlist.txt").read_text(encoding="utf-8")
    scopes_mapped = _map_scopes(rows, allowlist_text) if allowlist_text is not None else 0

    callers_checked = 0
    done_checked = 0
    unverified = 0
    for row in rows:
        if row["source"] == "live-state":
            continue
        if reader is read_source_line and not _is_verifiable(row):
            unverified += 1
            continue
        if row["decision"] != "rename":
            _check_computed(row, scanner)
            continue
        if row["status"] == "open":
            for caller in _split(row["callers"]):
                path_part, line_part = caller.rsplit(":", 1)
                text = reader(row, path_part, int(line_part))
                if text is None or not holds_token(row, text):
                    raise _fail(row, f"caller {caller} no longer holds {row['token']!r}")
                callers_checked += 1
            _check_computed(row, scanner)
        else:
            hits = live_hits(row, scanner)
            if hits:
                raise _fail(
                    row,
                    f"done row's old token {row['token']!r} is still present at {hits[0][:200]}",
                )
            done_checked += 1

    hits_checked = 0
    hosted_skipped = False
    if completeness_hits is not None or from_csv:
        source = completeness_hits if completeness_hits is not None else collect_hits
        cache: dict[str, list[str] | None] = {}

        def hits_for(tree: str) -> list[str] | None:
            if tree not in cache:
                cache[tree] = source(tree)
            return cache[tree]

        # Ids first: "clawdi.x.v1 has no row" names the decision to make, where an uncovered
        # `path:line` only says a line is missing one.
        check_schema_ids(rows, hits_for)
        hits_checked, hosted_skipped = check_completeness(rows, hits_for)

    return InventoryResult(
        rows=len(rows),
        scopes=scopes_mapped,
        callers=callers_checked,
        done=done_checked,
        unverified=unverified,
        hits=hits_checked,
        hosted_skipped=hosted_skipped,
    )


def main() -> None:
    try:
        result = validate_inventory()
    except InventoryError as error:
        raise SystemExit(f"rebrand inventory failed: {error}") from error
    if result.skipped:
        print(SKIP_LINE)
        return
    summary = (
        f"rebrand inventory passed: {result.rows} rows, {result.scopes} scopes mapped, "
        f"{result.callers} callers verified, {result.done} done rows proven absent, "
        f"{result.hits} hits covered"
    )
    if result.unverified:
        summary += f", {result.unverified} iforge-hosted rows unverified"
    if result.hosted_skipped:
        summary += f", iforge-hosted completeness skipped ({_HOSTED_ENV} unset)"
    print(summary)


if __name__ == "__main__":
    main()
