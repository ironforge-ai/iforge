"""Red and green proof for the phase 06.5.10 rebrand inventory checker.

``scripts/check_rebrand_inventory.py`` reads the phase's machine-readable inventory (the CSV that
D-15 makes the authority) and fails closed when a row breaks the column contract, when an open
rename row names a caller that no longer holds its token, or when a row marked done still has its
old token somewhere it should not. A checker whose failing behaviour was never demonstrated is a
green light with no bulb behind it, so every red case here injects rows and seams rather than
writing a corrupted inventory or a corrupted source file to disk.

The script is not an importable package (``scripts/`` has no ``__init__.py`` and the guards stay
runnable under bare ``python3``), so it is loaded by path, the same way
``test_rebrand_guards.py`` loads its siblings.
"""

from __future__ import annotations

import hashlib
import importlib.util
import shutil
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from tests.doc_contract import REPO_ROOT as _REPO_ROOT

_SCRIPTS = _REPO_ROOT / "scripts"


def _load_guard(name: str) -> ModuleType:
    """Load a bare ``scripts/*.py`` guard by path, under a namespaced module name."""
    path = _SCRIPTS / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"_rebrand_inventory_{name}", path)
    if spec is None or spec.loader is None:  # pragma: no cover - defensive
        raise ImportError(f"cannot load guard script {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


inventory = _load_guard("check_rebrand_inventory")


def _row(**overrides: str) -> dict[str, str]:
    """A valid, done rename row; a test overrides only the column it is about."""
    row = {
        "row_id": "INV-001",
        "source": "clawdi-fork",
        "family": "mcp-server-info",
        "token": '"name": "clawdi"',
        "match": "fixed",
        "paths": "backend/app/routes/mcp_bridge.py",
        "decision": "rename",
        "owner": "06.5.10",
        "reason": "",
        "new_name": "iforge",
        "cutover": "code",
        "status": "done",
        "scopes": "",
        "callers": "",
        "residue_ok": "",
        "notes": "",
    }
    row.update(overrides)
    return row


def _no_hits(_row: dict[str, str]) -> list[str]:
    return []


def _csv_text(rows: list[dict[str, str]], header: tuple[str, ...] | None = None) -> str:
    import csv
    import io

    columns = header if header is not None else inventory.HEADER
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, fieldnames=list(columns), lineterminator="\n")
    writer.writeheader()
    for row in rows:
        writer.writerow({column: row.get(column, "") for column in columns})
    return buffer.getvalue()


def test_missing_inventory_skips(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """D-22. CI never depends on ``.planning``: no inventory means a one-line SKIP, exit 0."""
    result = inventory.validate_inventory(csv_path=tmp_path / "absent" / "06.5.10-INVENTORY.csv")
    assert result.skipped is True

    monkeypatch.setattr(inventory, "ROOT", tmp_path)
    inventory.main()

    assert capsys.readouterr().out == "rebrand inventory: SKIP (no .planning)\n"


def test_header_must_match() -> None:
    """The header is the contract every later plan relies on; the first drift is named."""
    drifted = list(inventory.HEADER)
    drifted[6] = "verdict"

    with pytest.raises(inventory.InventoryError, match="verdict"):
        inventory.load_rows(_csv_text([_row()], header=tuple(drifted)))


@pytest.mark.parametrize(
    ("overrides", "needle"),
    [
        ({"decision": "rename", "owner": "06.6"}, "owner"),
        (
            {"decision": "keep", "owner": "-", "reason": "misc", "status": "-", "cutover": "-"},
            "reason",
        ),
        (
            {"decision": "defer", "owner": "06.6", "reason": "", "status": "-", "cutover": "-"},
            "reason",
        ),
        ({"status": "-"}, "status"),
        ({"source": "elsewhere"}, "source"),
        ({"match": "glob"}, "match"),
        ({"cutover": "later"}, "cutover"),
        ({"scopes": "not-hex"}, "scopes"),
    ],
)
def test_enums_are_enforced(overrides: dict[str, str], needle: str) -> None:
    """Each enum violation raises, and names the row so the fix is a lookup, not a search."""
    with pytest.raises(inventory.InventoryError, match=r"INV-001") as raised:
        inventory.validate_inventory(rows=[_row(**overrides)], grep=_no_hits)

    assert needle in str(raised.value)


def test_open_rename_callers_must_hold_token() -> None:
    """An open rename row's file:line callers must still hold its token."""
    row = _row(owner="06.5.11", status="open", callers="app/a.py:7")
    hit = ["app/a.py:7:call to clawdi here"]

    holds = inventory.validate_inventory(
        rows=[row],
        read_line=lambda _row, _path, _line: '    x = {"name": "clawdi"}',
        grep=lambda _row: ['app/a.py:7:    x = {"name": "clawdi"}'],
    )
    assert holds.callers == 1

    with pytest.raises(inventory.InventoryError, match=r"app/a\.py:7"):
        inventory.validate_inventory(
            rows=[row],
            read_line=lambda _row, _path, _line: "    x = {}",
            grep=lambda _row: hit,
        )


def test_done_row_old_token_absent() -> None:
    """D-18. A done row is proven by absence, outside history, guard files and residue_ok."""
    row = _row()
    hit = '    "name": "clawdi",'

    with pytest.raises(inventory.InventoryError, match=r"backend/app/routes/other\.py:12"):
        inventory.validate_inventory(
            rows=[row], grep=lambda _row: [f"backend/app/routes/other.py:12:{hit}"]
        )

    allowed = _row(residue_ok="backend/tests")
    proven = inventory.validate_inventory(
        rows=[allowed], grep=lambda _row: [f"backend/tests/test_x.py:3:{hit}"]
    )
    assert proven.done == 1

    ignored = inventory.validate_inventory(
        rows=[row],
        grep=lambda _row: [
            f".planning/phases/x/PLAN.md:1:{hit}",
            f"CHANGELOG.md:5:{hit}",
            f"backend/alembic/versions/abc_x.py:9:{hit}",
            f"scripts/check_rebrand_carveouts.py:4:{hit}",
            f"backend/tests/test_rebrand_guards.py:8:{hit}",
            f"config/rebrand-allowlist.txt:2:{hit}",
        ],
    )
    assert ignored.done == 1


def test_duplicate_row_id_rejected() -> None:
    with pytest.raises(inventory.InventoryError, match="INV-001"):
        inventory.validate_inventory(rows=[_row(), _row(token="x")], grep=_no_hits)


def test_inventory_checker_is_wired() -> None:
    """The checker runs for every profile, after the residual scanner it reads from."""
    runner = (_REPO_ROOT / "scripts/test.sh").read_text(encoding="utf-8")

    residual_at = runner.index("scripts/check_rebrand_residual.py")
    inventory_at = runner.index("scripts/check_rebrand_inventory.py")

    assert inventory_at > residual_at


def _refresher() -> ModuleType:
    """The refresh script, loaded lazily so a missing script fails only its own tests."""
    return _load_guard("refresh_rebrand_inventory")


_TWO_SCOPES = """\
# C-1 -- first scope heading
# CLASS: PERMANENT
alpha

# C-2 -- second scope heading
# CLASS: PERMANENT
beta
"""


def test_scope_key_is_sha1_prefix() -> None:
    scope = "# C-1 -- first scope heading"

    assert inventory.scope_key(scope) == hashlib.sha1(scope.encode()).hexdigest()[:8]


def test_every_scope_needs_a_row() -> None:
    """D-15. A scope no row names is a name nobody decided about."""
    first = inventory.scope_key("# C-1 -- first scope heading")
    second = inventory.scope_key("# C-2 -- second scope heading")

    with pytest.raises(inventory.InventoryError) as raised:
        inventory.validate_inventory(
            rows=[_row(scopes=first)], allowlist_text=_TWO_SCOPES, grep=_no_hits
        )

    assert "C-2 -- second scope heading" in str(raised.value)
    assert second in str(raised.value)

    both = inventory.validate_inventory(
        rows=[_row(scopes=first), _row(row_id="INV-002", scopes=second)],
        allowlist_text=_TWO_SCOPES,
        grep=_no_hits,
    )
    assert both.scopes == 2


def test_stale_scope_key_rejected() -> None:
    """A row naming a scope the allowlist no longer carries points at nothing."""
    first = inventory.scope_key("# C-1 -- first scope heading")
    second = inventory.scope_key("# C-2 -- second scope heading")

    with pytest.raises(inventory.InventoryError, match="deadbeef"):
        inventory.validate_inventory(
            rows=[_row(scopes=f"{first} {second} deadbeef")],
            allowlist_text=_TWO_SCOPES,
            grep=_no_hits,
        )


def _keep_row(**overrides: str) -> dict[str, str]:
    base = {
        "decision": "keep",
        "owner": "-",
        "reason": "upstream-owned",
        "new_name": "-",
        "cutover": "-",
        "status": "-",
        "callers": "5",
    }
    base.update(overrides)
    return _row(**base)


def test_keep_and_defer_counts_must_match() -> None:
    """Counts are computed, never typed: a stale number fails and says how to fix it."""
    three = ["a.py:1:x", "a.py:2:x", "b.py:3:x"]

    with pytest.raises(inventory.InventoryError) as raised:
        inventory.validate_inventory(rows=[_keep_row()], grep=lambda _row: three)

    message = str(raised.value)
    assert "5" in message
    assert "3" in message
    assert "run scripts/refresh_rebrand_inventory.py" in message

    matched = inventory.validate_inventory(rows=[_keep_row(callers="3")], grep=lambda _row: three)
    assert matched.rows == 1


def test_open_rename_callers_must_match_computed() -> None:
    """An open rename row lists exactly the callers a fresh scan finds."""
    row = _row(owner="06.5.11", status="open", callers="app/a.py:7")

    with pytest.raises(inventory.InventoryError, match="refresh_rebrand_inventory"):
        inventory.validate_inventory(
            rows=[row],
            read_line=lambda _row, _path, _line: '"name": "clawdi"',
            grep=lambda _row: ['app/a.py:7:"name": "clawdi"', 'app/b.py:9:"name": "clawdi"'],
        )


# --- 06.5.10-28: a closed phase may own no open rename row -------------------------------------


def test_a_closed_owner_may_not_hold_an_open_rename_row() -> None:
    """The 06.5.10 verification found 39 rename rows left open while every checker was green.

    A phase listed in CLOSED_OWNERS has closed, so a rename it owns must be done; the message
    names the row, the owner and the two ways out.
    """
    assert "06.5.10" in inventory.CLOSED_OWNERS

    open_row = _row(status="open", callers="app/a.py:7")
    with pytest.raises(inventory.InventoryError, match=r"INV-001") as raised:
        inventory.validate_inventory(
            rows=[open_row],
            read_line=lambda _row, _path, _line: '"name": "clawdi"',
            grep=lambda _row: ['app/a.py:7:"name": "clawdi"'],
        )

    message = str(raised.value)
    assert "06.5.10" in message
    assert "open" in message
    assert "done" in message  # the way out: land the rename
    assert "re-own" in message  # the other way out: hand the row to an open phase, with a reason


def test_a_done_row_of_a_closed_owner_passes() -> None:
    done = inventory.validate_inventory(rows=[_row(status="done")], grep=_no_hits)

    assert done.rows == 1
    assert done.done == 1


def test_an_open_rename_row_of_an_open_phase_passes() -> None:
    row = _row(owner="06.5.11", status="open", callers="app/a.py:7")

    result = inventory.validate_inventory(
        rows=[row],
        read_line=lambda _row, _path, _line: '"name": "clawdi"',
        grep=lambda _row: ['app/a.py:7:"name": "clawdi"'],
    )

    assert result.callers == 1


def test_keep_and_defer_rows_are_not_closed_owner_rows() -> None:
    keep = _keep_row(callers="0")
    defer = _defer_row()

    assert inventory.validate_inventory(rows=[keep, defer], grep=_no_hits).rows == 2
    # A closed phase never owns a keep or a defer row, so the rule has nothing to say about them;
    # a keep row's owner is `-` and a defer row's is 06.6.
    assert keep["owner"] not in inventory.CLOSED_OWNERS
    assert defer["owner"] not in inventory.CLOSED_OWNERS


def test_closed_owners_are_rename_owners() -> None:
    assert set(inventory.CLOSED_OWNERS) <= set(inventory.RENAME_OWNERS)


def test_the_real_inventory_has_no_open_row_owned_by_a_closed_phase() -> None:
    import csv

    paths = sorted((_REPO_ROOT / ".planning" / "phases").glob("06.5.10-*/06.5.10-INVENTORY.csv"))
    if not paths:
        pytest.skip("no .planning in the clean test runner")
    with paths[0].open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    stuck = [
        row["row_id"]
        for row in rows
        if row["decision"] == "rename"
        and row["owner"] in inventory.CLOSED_OWNERS
        and row["status"] != "done"
    ]

    assert stuck == []


def test_refresh_is_idempotent() -> None:
    """Refreshing twice is the same as once, and the markdown groups by decision then owner."""
    refresher = _refresher()
    hits = ["z/b.py:10:clawdi", "a/a.py:2:clawdi", "a/a.py:11:clawdi"]
    rows = [
        _row(row_id="INV-003", owner="06.5.11", status="open", token="clawdi"),
        _keep_row(row_id="INV-002", callers="0", token="clawdi"),
        _row(row_id="INV-001"),
        _row(
            row_id="INV-004",
            source="live-state",
            owner="06.5.11",
            status="open",
            callers="probe:units",
            token="clawdi",
        ),
    ]

    once = refresher.refresh(rows, grep=lambda _row: hits)
    twice = refresher.refresh(once, grep=lambda _row: hits)

    assert once == twice
    assert [row["row_id"] for row in once] == ["INV-001", "INV-002", "INV-003", "INV-004"]
    by_id = {row["row_id"]: row for row in once}
    assert by_id["INV-003"]["callers"] == "a/a.py:2 a/a.py:11 z/b.py:10"
    assert by_id["INV-002"]["callers"] == "3"
    assert by_id["INV-004"]["callers"] == "probe:units"

    markdown = refresher.render_markdown(once)
    # rename / 06.5.10 (INV-001), rename / 06.5.11 (INV-003, INV-004), keep / -.
    assert markdown.count("\n### ") == 3
    assert "INV-003" in markdown
    assert markdown.index("| decision |") < markdown.index("### ")


def test_refresh_touches_only_callers() -> None:
    """A refresh can never close a row, reopen one or widen residue_ok."""
    refresher = _refresher()
    rows = [
        _row(
            row_id="INV-001",
            owner="06.5.11",
            status="open",
            residue_ok="docs",
            scopes="0123abcd",
            notes="n",
        ),
        _keep_row(row_id="INV-002", callers="9", scopes="89abcdef"),
    ]
    before = [dict(row) for row in rows]

    refreshed = refresher.refresh(rows, grep=lambda _row: ["x.py:1:clawdi"])

    assert rows == before
    for old, new in zip(before, refreshed, strict=True):
        assert {k: v for k, v in old.items() if k != "callers"} == {
            k: v for k, v in new.items() if k != "callers"
        }


# --- Completeness (plan 06.5.10-03, D-13) ---------------------------------------------------
#
# The allowlist sees only the public pathspec, so "the allowlist is green" does not mean every
# name has a decision. Completeness is the second witness: every `git grep -Iin clawdi` hit in a
# completeness root, outside history and guard paths, must be matched by some inventory row.


def _defer_row(**overrides: str) -> dict[str, str]:
    """A valid defer row with a computed count of zero, for completeness cases."""
    base = {
        "row_id": "INV-100",
        "source": "clawdi-fork",
        "family": "internal-symbols",
        "token": "clawdi_foo",
        "match": "fixed",
        "paths": "",
        "decision": "defer",
        "owner": "06.6",
        "reason": "internal, no agent/operator sight, no peer",
        "new_name": "-",
        "cutover": "-",
        "status": "-",
        "callers": "0",
    }
    base.update(overrides)
    return _row(**base)


def _complete(rows: list[dict[str, str]], hits: list[str]) -> Any:
    return inventory.validate_inventory(
        rows=rows,
        grep=_no_hits,
        completeness_hits=lambda tree: hits if tree == "clawdi-fork" else [],
    )


def test_uncovered_hit_fails() -> None:
    """D-13. A hit no row matches is a name nobody decided; the error counts them and names five."""
    hits = [f"backend/app/x.py:{number}:clawdi_foo" for number in range(3, 10)]

    with pytest.raises(inventory.InventoryError) as raised:
        _complete([_defer_row(token="no_such_token")], hits)

    message = str(raised.value)
    assert "7 " in message
    for number in range(3, 8):
        assert f"backend/app/x.py:{number}" in message
    assert "backend/app/x.py:8" not in message

    covered = _complete([_defer_row()], hits)
    assert covered.rows == 1


def test_case_insensitive_hits_need_a_row() -> None:
    """The scan is `-i`; a row token is case-sensitive unless it carries `(?i)` itself."""
    hits = ["backend/app/x.py:3:    SETTING = CLAWDI_X"]

    with pytest.raises(inventory.InventoryError, match=r"backend/app/x\.py:3"):
        _complete([_defer_row(token="clawdi_x")], hits)

    regex = _defer_row(token="CLAWDI_[A-Z0-9_]+", match="regex")
    assert _complete([regex], hits).rows == 1


def test_paths_scope_a_row() -> None:
    """A row covers only hits under its `paths`: a prefix, or a glob where `*` crosses `/`."""
    scoped = _defer_row(token="clawdi", paths="backend/app/core/")

    assert _complete([scoped], ["backend/app/core/auth.py:1:clawdi"]).rows == 1
    with pytest.raises(inventory.InventoryError, match=r"backend/app/routes/a\.py:1"):
        _complete([scoped], ["backend/app/routes/a.py:1:clawdi"])

    glob = _defer_row(token="clawdi", paths="*.test.ts")
    assert _complete([glob], ["packages/cli/src/a.test.ts:4:clawdi"]).rows == 1
    with pytest.raises(inventory.InventoryError, match=r"packages/cli/src/a\.ts:4"):
        _complete([glob], ["packages/cli/src/a.ts:4:clawdi"])

    excluded = _defer_row(token="clawdi", paths=". :(exclude)docs/adr/0005-*")
    assert _complete([excluded], ["docs/a.md:1:clawdi"]).rows == 1
    with pytest.raises(inventory.InventoryError, match=r"docs/adr/0005-x\.md:2"):
        _complete([excluded], ["docs/adr/0005-x.md:2:clawdi"])


def test_a_row_of_another_source_does_not_cover() -> None:
    """Coverage is per source: a live-state row names a probe, never a file."""
    hits = ["backend/app/x.py:3:clawdi_foo"]
    live = _defer_row(source="live-state", callers="probe:cli_package_spec_old", decision="rename")
    live.update(owner="06.5.11", new_name="iforge_foo", cutover="migration", status="open")

    with pytest.raises(inventory.InventoryError, match=r"backend/app/x\.py:3"):
        _complete([live], hits)


def test_guard_reason_is_keep_only() -> None:
    """`guard` is a keep reason; it is free text on a defer row and ignored on a rename row."""
    keep = _keep_row(reason="guard", callers="0")
    assert inventory.validate_inventory(rows=[keep], grep=_no_hits).rows == 1

    defer = _defer_row(reason="guard")
    assert inventory.validate_inventory(rows=[defer], grep=_no_hits).rows == 1

    rename = _row(reason="guard")
    assert inventory.validate_inventory(rows=[rename], grep=_no_hits).rows == 1

    with pytest.raises(inventory.InventoryError, match="reason"):
        inventory.validate_inventory(rows=[_keep_row(reason="misc", callers="0")], grep=_no_hits)


def test_history_and_guard_paths_never_need_rows() -> None:
    """D-14. History is one keep class and guard files quote the old name on purpose."""
    hits = [
        ".planning/phases/x/PLAN.md:1:clawdi",
        "CHANGELOG.md:5:clawdi",
        "backend/alembic/versions/abc_x.py:9:clawdi",
        "scripts/check_rebrand_carveouts.py:4:clawdi",
        "scripts/refresh_rebrand_inventory.py:4:clawdi",
        "backend/tests/test_rebrand_guards.py:8:clawdi",
        "config/rebrand-allowlist.txt:2:clawdi",
    ]

    assert _complete([_defer_row(token="no_such_token")], hits).rows == 1


def test_completeness_roots_are_declared() -> None:
    """The roots the scan covers are data, so a widened scan is a reviewable diff."""
    assert "backend" in inventory.COMPLETENESS_ROOTS


# --- Schema ids and the pinned names (plan 06.5.10-03, D-19 and D-10) -----------------------
#
# Host-side only: these read the real tree and the real inventory, which the clean test runner
# does not carry (D-22), the same split `test_rebrand_guards.py` documents for `_NEEDS_GIT`.

_NEEDS_GIT = pytest.mark.skipif(
    not (_REPO_ROOT / ".git").exists(),
    reason="needs repository metadata; the clean test runner has no checkout",
)

_SCHEMA_FAMILIES = ("cli-json-id", "runtime-wire-id", "internal-schema-id")


def _id_row(token: str, family: str = "cli-json-id", **overrides: str) -> dict[str, str]:
    base = {
        "family": family,
        "token": token,
        "paths": "",
        "owner": "06.5.11",
        "status": "open",
        "callers": "",
        "row_id": f"INV-{abs(hash(token)) % 900 + 100}",
    }
    base.update(overrides)
    return _row(**base)


def test_every_schema_id_needs_exactly_one_row() -> None:
    """D-19. Each distinct `clawdi.<name>.vN` id carries its own decision, never a shared one."""
    hits = [
        'packages/cli/src/commands/a.ts:3:  schemaVersion: "clawdi.agentList.v1",',
        "backend/app/x.py:9:ID = 'clawdi.runtime-bundle.v2'",
        "packages/cli/src/runtime/a.ts:4:// clawdi.hosted-runtime.manifest.v1, clawdi.agentList.v1",
    ]
    listed = _id_row("clawdi.agentList.v1", row_id="INV-201")
    wire = _id_row("clawdi.runtime-bundle.v2", "runtime-wire-id", row_id="INV-202")
    manifest = _id_row("clawdi.hosted-runtime.manifest.v1", "runtime-wire-id", row_id="INV-203")

    with pytest.raises(inventory.InventoryError, match=r"clawdi\.runtime-bundle\.v2"):
        _complete([listed, manifest], hits)

    assert _complete([listed, wire, manifest], hits).rows == 3

    twin = _id_row("clawdi.agentList.v1", "internal-schema-id", row_id="INV-204")
    with pytest.raises(inventory.InventoryError, match=r"exactly one.*clawdi\.agentList\.v1"):
        _complete([listed, wire, manifest, twin], hits)


def test_schema_id_regex_matches_multi_segment_ids() -> None:
    ids = {
        match.group(0)
        for match in inventory.SCHEMA_ID.finditer(
            "clawdi.whatsapp.sidecar-health.v1 clawdi.hosted-runtime.manifest.v2 clawdi.setup.v1 "
            "clawdi.noversion clawdi.x"
        )
    }

    assert ids == {
        "clawdi.whatsapp.sidecar-health.v1",
        "clawdi.hosted-runtime.manifest.v2",
        "clawdi.setup.v1",
    }


@_NEEDS_GIT
def test_schema_ids_each_have_a_row() -> None:
    """The real tree: every id outside history and guard paths has exactly one classified row."""
    path = inventory.find_inventory()
    if path is None:
        pytest.skip("no inventory CSV (D-22)")
    rows = inventory.load_rows(path.read_text(encoding="utf-8"))
    hits = inventory.collect_hits("clawdi-fork")
    assert hits is not None

    checked = inventory.check_schema_ids(rows, lambda _tree: hits)

    assert checked >= 150
    by_family = {family: [r for r in rows if r["family"] == family] for family in _SCHEMA_FAMILIES}
    for row in by_family["cli-json-id"] + by_family["runtime-wire-id"]:
        assert (row["decision"], row["owner"]) == ("rename", "06.5.10")
    for row in by_family["internal-schema-id"]:
        assert (row["decision"], row["owner"]) == ("defer", "06.6")
        assert row["reason"] == "internal, no agent/operator sight, no peer"


def test_completeness_roots_cover_every_clawdi_fork_root() -> None:
    """D-13: the scan reaches every root the inventory claims, plus the root files."""
    roots = set(inventory.COMPLETENESS_ROOTS)

    for root in (
        "backend",
        "packages",
        "apps",
        "scripts",
        "docs",
        "docker",
        "config",
        "deploy",
        ".github",
    ):
        assert root in roots
    assert any(entry.startswith(":(glob)") for entry in roots)


def test_pinned_names_section_is_rendered() -> None:
    """D-10. The names the agent rebuild uses as given are pinned in the rendered view."""
    refresher = _refresher()

    markdown = refresher.render_markdown([_row()])

    assert "Pinned agent-facing names (D-10)" in markdown
    pinned = dict(refresher.PINNED_NAMES)
    assert pinned["MCP server name in tenant configs"] == "iforge"
    assert pinned["MCP serverInfo.name"] == "iforge"
    assert pinned["Tool names"] == "iforge__<tool>"
    assert pinned["Skill"] == "skills/iforge"
    assert pinned["Manifest key"] == "iforgeCli"
    assert pinned["Product name in the system prompt"] == "iforge"
    for name, value in pinned.items():
        assert f"| {name} | `{value}` |" in markdown or value in markdown


# --- iforge-hosted completeness and live-state labels (plan 06.5.10-03, D-12) ----------------

_NEEDS_GIT_BINARY = pytest.mark.skipif(shutil.which("git") is None, reason="needs the git binary")


def _hosted_row(**overrides: str) -> dict[str, str]:
    base = {
        "row_id": "INV-300",
        "source": "iforge-hosted",
        "family": "checkout-directory-name",
        "token": "clawdi-fork",
        "paths": "",
        "decision": "defer",
        "owner": "06.6",
        "reason": "local checkout directory name; renamed only if the directory is",
        "new_name": "-",
        "cutover": "-",
        "status": "-",
        "callers": "0",
    }
    base.update(overrides)
    return _row(**base)


def _live_row(callers: str) -> dict[str, str]:
    return _row(
        row_id="INV-310",
        source="live-state",
        family="db-rows",
        token="clawdi@",
        paths="",
        owner="06.5.11",
        status="open",
        cutover="migration",
        callers=callers,
    )


def test_iforge_hosted_completeness_needs_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """D-12. iforge-hosted is a second repository, read only when the env var names it."""
    monkeypatch.delenv("IFORGE_HOSTED_PATH", raising=False)
    assert inventory.collect_hits("iforge-hosted") is None

    skipped = inventory.validate_inventory(
        rows=[_hosted_row()],
        grep=_no_hits,
        completeness_hits=lambda tree: None if tree == "iforge-hosted" else [],
    )
    assert skipped.hosted_skipped is True
    assert skipped.hits == 0

    other = tmp_path / "other"
    other.mkdir()
    (other / "pyproject.toml").write_text('[project]\nname = "something-else"\n', encoding="utf-8")
    monkeypatch.setenv("IFORGE_HOSTED_PATH", str(other))
    with pytest.raises(inventory.InventoryError, match="iforge-hosted"):
        inventory.collect_hits("iforge-hosted")

    hits = ["app/compute/x.py:7:CLAWDI_THING = 1"]
    with pytest.raises(inventory.InventoryError, match=r"app/compute/x\.py:7"):
        inventory.validate_inventory(
            rows=[_hosted_row()],
            grep=_no_hits,
            completeness_hits=lambda tree: hits if tree == "iforge-hosted" else [],
        )
    covered = inventory.validate_inventory(
        rows=[_hosted_row(token="CLAWDI_THING")],
        grep=_no_hits,
        completeness_hits=lambda tree: hits if tree == "iforge-hosted" else [],
    )
    assert covered.hosted_skipped is False
    assert covered.hits == 1


@_NEEDS_GIT_BINARY
def test_iforge_hosted_hits_come_from_the_named_checkout(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The real collector reads the checkout the env var names and drops the guard paths."""
    import subprocess

    repo = tmp_path / "hosted"
    (repo / "app").mkdir(parents=True)
    (repo / "scripts" / "rebrand-residue-probe").mkdir(parents=True)
    (repo / "pyproject.toml").write_text('[project]\nname = "iforge-hosted"\n', encoding="utf-8")
    (repo / "app" / "a.py").write_text("x = 'clawdi-fork'\n", encoding="utf-8")
    (repo / "scripts" / "rebrand-residue-probe" / "01.sh").write_text("clawdi\n", encoding="utf-8")
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    monkeypatch.setenv("IFORGE_HOSTED_PATH", str(repo))

    hits = inventory.collect_hits("iforge-hosted")

    assert hits == ["app/a.py:1:x = 'clawdi-fork'"]


def test_iforge_hosted_guard_paths_never_need_rows() -> None:
    """The residue probe and the cutover procedure quote the old names on purpose (plans 02, 07)."""
    hits = [
        "scripts/rebrand-residue-probe/01-cloud-api-db.sh:3:clawdi@",
        "scripts/rebrand-cutover/02.sh:3:clawdi",
        "tests/test_rebrand_residue_probe_runbook.py:9:clawdi",
        "tests/test_rebrand_cutover_runbook.py:9:clawdi",
        "docs/runbooks/production/rebrand-residue-probe.md:4:clawdi",
        "docs/runbooks/production/rebrand-cutover.md:4:clawdi",
    ]

    result = inventory.validate_inventory(
        rows=[_hosted_row(token="nothing")],
        grep=_no_hits,
        completeness_hits=lambda tree: hits if tree == "iforge-hosted" else [],
    )

    assert result.hits == 0
    assert "scripts/rebrand-residue-probe/" in inventory.IFORGE_HOSTED_GUARD_EXCLUDES


def test_live_state_rows_name_known_labels() -> None:
    """A probe label outside plan 02's vocabulary points at no measurement."""
    ok = inventory.validate_inventory(
        rows=[_live_row("probe:cli_package_spec_old probe:residue-host:units")], grep=_no_hits
    )
    assert ok.rows == 1

    with pytest.raises(inventory.InventoryError, match=r"probe:made_up_label"):
        inventory.validate_inventory(rows=[_live_row("probe:made_up_label")], grep=_no_hits)

    assert "api_keys_old_prefix" in inventory.LIVE_STATE_LABELS
    assert "residue-config:clawdi_env_names" in inventory.LIVE_STATE_LABELS
