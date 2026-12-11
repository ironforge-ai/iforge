"""Behaviour proof for ``scripts/rewrite_package_scope.py``, the workspace-scope codemod.

The fork renamed its five workspace packages from ``@clawdi/<name>`` to ``@iforge/<name>``.
Every upstream merge step brings files that still import the old scope, so the codemod rewrites
them and ``--check`` (wired into ``scripts/test.sh``) refuses any that remain.
``--resolve-unmerged`` takes the one class of merge conflict that is provably only that rewrite.

Every case runs the script as a subprocess against a throwaway git repository passed with
``--root``, so nothing here touches the working tree under test. The one exception is
``test_real_tree_is_clean``, which runs ``--check`` over the checkout and therefore needs
repository metadata; ``scripts/test.sh`` copies the tree into the runner without ``.git`` and
enforces the same check host-side before the compose build.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

from tests.doc_contract import REPO_ROOT as _REPO_ROOT

_SCRIPT = _REPO_ROOT / "scripts" / "rewrite_package_scope.py"

_NEEDS_GIT = pytest.mark.skipif(
    not (_REPO_ROOT / ".git").exists(),
    reason=(
        "needs repository metadata; scripts/test.sh runs `rewrite_package_scope.py --check` "
        "host-side against the real checkout"
    ),
)

_GIT_IDENTITY = ("-c", "user.name=scope-test", "-c", "user.email=scope-test@example.invalid")


def _git(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *_GIT_IDENTITY, "-c", "commit.gpgsign=false", *args],
        cwd=root,
        check=check,
        capture_output=True,
        text=True,
    )


def _write(root: Path, files: dict[str, str]) -> None:
    for relative, text in files.items():
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")


def _repo(tmp_path: Path, files: dict[str, str]) -> Path:
    """A committed throwaway repository holding ``files``."""
    root = tmp_path / "repo"
    root.mkdir()
    _git(root, "init", "-q", "-b", "main")
    _write(root, files)
    _git(root, "add", "-A")
    _git(root, "commit", "-q", "-m", "fixture")
    return root


def _run(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(_SCRIPT), "--root", str(root), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def test_check_finds_one_leak(tmp_path: Path) -> None:
    root = _repo(tmp_path, {"apps/x.ts": 'import { x } from "@clawdi/shared/view";\n'})

    result = _run(root, "--check")

    assert result.returncode == 1
    assert "apps/x.ts:1" in result.stdout
    assert "scope-check leaks=1" in result.stdout


def test_apply_rewrites_five_scopes_only(tmp_path: Path) -> None:
    root = _repo(
        tmp_path,
        {
            "apps/x.ts": (
                'import a from "@clawdi/shared/view";\n'
                'import b from "@clawdi/whatsapp-baileys-sidecar";\n'
            ),
            "apps/package.json": (
                '{"@clawdi/mobile": "workspace:*", "@clawdi/desktop": "workspace:*", '
                '"@clawdi/cli": "workspace:*"}\n'
            ),
            "packages/cli/plugin.ts": (
                'name: "@clawdi/openclaw-managed-provider",\nname: "@clawdi/runtime-mcp",\n'
            ),
        },
    )

    applied = _run(root, "--apply")

    assert applied.returncode == 0, applied.stderr
    assert "scope-apply files=2 rewrites=5" in applied.stdout
    assert (root / "apps/x.ts").read_text(encoding="utf-8") == (
        'import a from "@iforge/shared/view";\nimport b from "@iforge/whatsapp-baileys-sidecar";\n'
    )
    assert (root / "apps/package.json").read_text(encoding="utf-8") == (
        '{"@iforge/mobile": "workspace:*", "@iforge/desktop": "workspace:*", '
        '"@iforge/cli": "workspace:*"}\n'
    )
    assert (root / "packages/cli/plugin.ts").read_text(encoding="utf-8") == (
        'name: "@clawdi/openclaw-managed-provider",\nname: "@clawdi/runtime-mcp",\n'
    )
    assert _run(root, "--check").returncode == 0


def test_keep_classes_and_excluded_paths(tmp_path: Path) -> None:
    fixture = 'cli_package_spec="@clawdi/cli@1.2.3-test",\n'
    root = _repo(
        tmp_path,
        {
            "backend/tests/test_runtime_observation_companion.py": fixture,
            ".planning/notes.md": "uses @clawdi/shared historically\n",
            "bun.lock": '"@clawdi/shared": ["@clawdi/shared@workspace:packages/shared"]\n',
            "other.lock": "@clawdi/mobile\n",
            "apps/y.ts": 'import z from "@clawdi/shared";\n',
        },
    )
    # The keep class is the fixture path plus the literal, so the same literal elsewhere leaks.
    leaked = _run(root, "--check")
    assert leaked.returncode == 1
    assert "apps/y.ts:1" in leaked.stdout
    assert "test_runtime_observation_companion" not in leaked.stdout
    assert ".planning" not in leaked.stdout
    assert "bun.lock" not in leaked.stdout
    assert "other.lock" not in leaked.stdout

    applied = _run(root, "--apply")
    assert applied.returncode == 0, applied.stderr
    assert "scope-apply files=1 rewrites=1" in applied.stdout
    kept = root / "backend/tests/test_runtime_observation_companion.py"
    assert kept.read_text(encoding="utf-8") == fixture
    assert (root / ".planning/notes.md").read_text(encoding="utf-8") == (
        "uses @clawdi/shared historically\n"
    )
    assert "@clawdi/shared" in (root / "bun.lock").read_text(encoding="utf-8")

    clean = _run(root, "--check")
    assert clean.returncode == 0
    assert clean.stdout.strip() == "scope-check leaks=0"


@_NEEDS_GIT
def test_real_tree_is_clean() -> None:
    result = subprocess.run(
        [sys.executable, str(_SCRIPT), "--check"],
        cwd=_REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    assert result.stdout.strip() == "scope-check leaks=0"


# ---- --resolve-unmerged ----------------------------------------------------------------------

_BASE = 'import { a } from "@clawdi/shared";\n\nexport const keep = 1;\n'


def _conflicted_repo(tmp_path: Path, *, ours: str | None, theirs: str | None) -> Path:
    """A repository stopped mid-merge of ``theirs`` into ``ours`` over one file.

    ``None`` as a side's content deletes the file on that side.
    """
    root = _repo(tmp_path, {"apps/x.ts": _BASE, "README.md": "base\n"})
    _git(root, "checkout", "-q", "-b", "theirs")
    if theirs is None:
        _git(root, "rm", "-q", "apps/x.ts")
    else:
        _write(root, {"apps/x.ts": theirs})
        _git(root, "add", "apps/x.ts")
    _git(root, "commit", "-q", "-m", "theirs")
    _git(root, "checkout", "-q", "main")
    if ours is None:
        _git(root, "rm", "-q", "apps/x.ts")
    else:
        _write(root, {"apps/x.ts": ours})
        _git(root, "add", "apps/x.ts")
    _git(root, "commit", "-q", "-m", "ours")
    merged = _git(root, "merge", "--no-edit", "theirs", check=False)
    assert merged.returncode != 0, "fixture must produce a conflict"
    assert _git(root, "ls-files", "-u").stdout.strip(), "fixture must leave an unmerged path"
    return root


def test_resolve_takes_scope_only_conflict(tmp_path: Path) -> None:
    ours = 'import { a } from "@iforge/shared";\n\nexport const keep = 1;\n'
    tail = "\nexport const keep = 1;\nexport const added = 2;\n"
    theirs = 'import { a, b } from "@clawdi/shared";\n' + tail
    root = _conflicted_repo(tmp_path, ours=ours, theirs=theirs)

    result = _run(root, "--resolve-unmerged")

    assert result.returncode == 0, result.stderr
    assert "resolved apps/x.ts" in result.stdout
    assert "scope-resolve resolved=1 left=0" in result.stdout
    assert (root / "apps/x.ts").read_text(encoding="utf-8") == (
        'import { a, b } from "@iforge/shared";\n\n'
        "export const keep = 1;\nexport const added = 2;\n"
    )
    assert _git(root, "ls-files", "-u").stdout.strip() == ""
    assert _git(root, "diff", "--name-only", "--diff-filter=U").stdout.strip() == ""


def test_resolve_leaves_substantive_conflict(tmp_path: Path) -> None:
    ours = 'import { a } from "@iforge/shared";\n\nexport const keep = 999;\n'
    theirs = 'import { a, b } from "@clawdi/shared";\n\nexport const keep = 1;\n'
    root = _conflicted_repo(tmp_path, ours=ours, theirs=theirs)
    before = (root / "apps/x.ts").read_text(encoding="utf-8")

    result = _run(root, "--resolve-unmerged")

    assert result.returncode == 0, result.stderr
    assert "scope-resolve resolved=0 left=1" in result.stdout
    assert "resolved apps/x.ts" not in result.stdout
    assert _git(root, "ls-files", "-u").stdout.strip() != ""
    assert (root / "apps/x.ts").read_text(encoding="utf-8") == before


def test_resolve_leaves_modify_delete(tmp_path: Path) -> None:
    ours = 'import { a } from "@iforge/shared";\n\nexport const keep = 1;\n'
    root = _conflicted_repo(tmp_path, ours=ours, theirs=None)

    result = _run(root, "--resolve-unmerged")

    assert result.returncode == 0, result.stderr
    assert "scope-resolve resolved=0 left=1" in result.stdout
    assert _git(root, "ls-files", "-u").stdout.strip() != ""
