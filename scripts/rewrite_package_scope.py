#!/usr/bin/env python3
"""Rewrite the upstream ``@clawdi/<workspace>`` package scope to the fork's ``@iforge/<workspace>``.

WHY THIS EXISTS. The fork renamed its five workspace packages to ``@iforge/*`` (82f2d226d, D-01:
package names a user sees are iforge, with no alias). Upstream still spells them ``@clawdi/*``, and
its range adds well over a thousand references in new apps, so every upstream merge step brings
cleanly merged files that import a package which does not exist here and ``bun install`` cannot
resolve the workspace. This script is the one deterministic rewrite every merge step runs.

THE PATTERN IS A CLOSED ALTERNATION OF FIVE NAMES, never ``@clawdi/`` followed by anything.
``@clawdi/openclaw-managed-provider`` and ``@clawdi/runtime-mcp`` are external names that this
repository does not own, and a wider regex would rename them to packages that do not exist. A
shape the pattern matches but must not rewrite becomes a NAMED keep class below, with a reason --
the same rule ``scripts/rewrite_brand_strings.py`` follows. Do not widen the regex to make a run
green.

MODES.
  --check             exit 1 and print ``PATH:LINE: leak`` for every unkept occurrence, then a
                      ``scope-check leaks=N`` summary. A clean run prints only the summary.
  --apply             rewrite the occurrences in place and print
                      ``scope-apply files=N rewrites=M``.
  --resolve-unmerged  take, mechanically, the merge conflicts that are only this rewrite; see
                      ``resolve_unmerged``.

``--root DIR`` points any mode at a different repository (the tests use throwaway ones).

Standard library only, so it runs under bare ``python3`` on the host. Red and green behaviour is
proven by ``backend/tests/test_rewrite_package_scope.py``.
"""

from __future__ import annotations

import fnmatch
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

DEFAULT_ROOT = Path(__file__).resolve().parents[1]

# The five workspace packages the fork renamed. The lookahead refuses a longer name that merely
# starts with one of them (``@clawdi/cli-foo``), which ``\b`` would have accepted because ``-`` is a
# non-word character. ``@clawdi/cli@1.2.3`` still matches: ``@`` is allowed to follow.
WORKSPACE_NAMES = ("shared", "mobile", "desktop", "cli", "whatsapp-baileys-sidecar")
OLD_SCOPE = "@clawdi/"
NEW_SCOPE = "@iforge/"
PATTERN = re.compile(r"@clawdi/(" + "|".join(WORKSPACE_NAMES) + r")(?![\w-])")


@dataclass(frozen=True)
class KeepClass:
    """A named reason an occurrence the pattern matches is left alone."""

    glob: str
    literals: tuple[str, ...]
    reason: str


# name -> KeepClass. An occurrence is kept when its path matches ``glob`` and the text starting at
# the match begins with one of ``literals`` (an empty literal keeps every occurrence in the path).
KEEP_CLASSES: dict[str, KeepClass] = {
    # Never matched by PATTERN (the names are not in the alternation); listed so the class is named
    # and a test can prove the pattern leaves them alone.
    "external-plugin": KeepClass(
        glob="*",
        literals=("@clawdi/openclaw-managed-provider", "@clawdi/runtime-mcp"),
        reason="published by upstream, not workspace packages of this repository",
    ),
    # A legacy package-spec string the runtime-observation companion accepts from older installs.
    "legacy-cli-spec-fixture": KeepClass(
        glob="backend/tests/test_runtime_observation_companion.py",
        literals=("@clawdi/cli@1.2.3-test",),
        reason="a legacy installed-CLI package spec fed to the companion as test input",
    ),
    # This codemod and its test spell the old scope on purpose.
    "self": KeepClass(
        glob="*rewrite_package_scope.py",
        literals=("",),
        reason="the codemod and its test name the old scope as data",
    ),
}

# Paths no rewrite touches. ``.planning`` is the historical record, and lockfiles are generated.
EXCLUDED_PREFIXES = (".planning/",)
EXCLUDED_BASENAME_GLOBS = ("bun.lock", "bun.lockb", "*.lock")


class ScopeError(RuntimeError):
    """A domain failure the CLI reports as a readable message."""


def _git(root: Path, *args: str, text: bool = False) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=text,
        check=False,
    )


def is_excluded(path: str) -> bool:
    if any(path.startswith(prefix) for prefix in EXCLUDED_PREFIXES):
        return True
    basename = path.rsplit("/", 1)[-1]
    return any(fnmatch.fnmatchcase(basename, glob) for glob in EXCLUDED_BASENAME_GLOBS)


def tracked_paths(root: Path) -> list[str]:
    """Every tracked path, once, in git's order. Unmerged paths list several stages."""
    result = _git(root, "ls-files", "-z")
    if result.returncode != 0:
        raise ScopeError(f"git ls-files failed in {root}: {result.stderr.decode(errors='replace')}")
    seen: dict[str, None] = {}
    for raw in result.stdout.split(b"\0"):
        if raw:
            seen.setdefault(raw.decode("utf-8", errors="surrogateescape"), None)
    return list(seen)


def decode_text(data: bytes) -> str | None:
    """The text of a non-binary UTF-8 file, else None."""
    if b"\0" in data:
        return None
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _keep_reason(path: str, line: str, start: int) -> str | None:
    for name, keep in KEEP_CLASSES.items():
        if not fnmatch.fnmatchcase(path, keep.glob):
            continue
        if any(line.startswith(literal, start) for literal in keep.literals):
            return name
    return None


def find_occurrences(path: str, text: str) -> list[tuple[int, str | None]]:
    """``(line number, keep class or None)`` for every pattern match in ``text``."""
    found: list[tuple[int, str | None]] = []
    for number, line in enumerate(text.split("\n"), start=1):
        for match in PATTERN.finditer(line):
            found.append((number, _keep_reason(path, line, match.start())))
    return found


def apply_text(path: str, text: str) -> tuple[str, int]:
    """``text`` with every unkept occurrence rewritten, and how many were."""
    if is_excluded(path):
        return text, 0
    rewrites = 0
    lines = text.split("\n")
    for index, line in enumerate(lines):
        pieces: list[str] = []
        cursor = 0
        for match in PATTERN.finditer(line):
            if _keep_reason(path, line, match.start()) is not None:
                continue
            pieces.append(line[cursor : match.start()])
            pieces.append(NEW_SCOPE + match.group(1))
            cursor = match.end()
            rewrites += 1
        if pieces:
            pieces.append(line[cursor:])
            lines[index] = "".join(pieces)
    return "\n".join(lines), rewrites


def _scannable(root: Path):
    """Yield ``(path, text)`` for every tracked, non-excluded, non-binary file on disk."""
    for path in tracked_paths(root):
        if is_excluded(path):
            continue
        file = root / path
        if file.is_symlink() or not file.is_file():
            continue
        text = decode_text(file.read_bytes())
        if text is not None:
            yield path, text


def run_check(root: Path) -> tuple[int, str]:
    leaks: list[str] = []
    for path, text in _scannable(root):
        for number, keep in find_occurrences(path, text):
            if keep is None:
                leaks.append(f"{path}:{number}: leak")
    summary = f"scope-check leaks={len(leaks)}"
    return (1 if leaks else 0), "\n".join([*leaks, summary])


def run_apply(root: Path) -> str:
    files = 0
    rewrites = 0
    for path, text in _scannable(root):
        rewritten, count = apply_text(path, text)
        if count:
            (root / path).write_bytes(rewritten.encode("utf-8"))
            files += 1
            rewrites += count
    return f"scope-apply files={files} rewrites={rewrites}"


_REGULAR_MODES = ("100644", "100755")


def unmerged_stages(root: Path) -> dict[str, dict[int, tuple[str, str]]]:
    """``path -> {stage: (mode, blob sha)}`` for every unmerged index entry."""
    result = _git(root, "ls-files", "-u", "-z")
    if result.returncode != 0:
        raise ScopeError(
            f"git ls-files -u failed in {root}: {result.stderr.decode(errors='replace')}"
        )
    stages: dict[str, dict[int, tuple[str, str]]] = {}
    for raw in result.stdout.split(b"\0"):
        if not raw:
            continue
        meta, _, path_bytes = raw.partition(b"\t")
        mode, sha, stage = meta.decode("ascii").split(" ")
        path = path_bytes.decode("utf-8", errors="surrogateescape")
        stages.setdefault(path, {})[int(stage)] = (mode, sha)
    return stages


def _blob_text(root: Path, sha: str) -> str | None:
    result = _git(root, "cat-file", "blob", sha)
    if result.returncode != 0:
        return None
    return decode_text(result.stdout)


def _resolvable(root: Path, path: str, stages: dict[int, tuple[str, str]]) -> str | None:
    """Their side with the scope rewritten, when this conflict is provably only the rewrite.

    The rule is the 06.1 rebrand-only rule made executable. The merge base (stage 1), run through
    the same rewrite, must equal OUR side (stage 2) byte for byte: that proves our whole change
    to the file was the scope rename and nothing else, so taking THEIR side (stage 3) with the same
    rename applied cannot discard a fork edit. Anything else -- a modify/delete, a binary or
    excluded path, a mode change, an extra fork hunk -- returns None and stays for a human.
    """
    if is_excluded(path) or set(stages) != {1, 2, 3}:
        return None
    modes = {mode for mode, _sha in stages.values()}
    if len(modes) != 1 or not modes <= set(_REGULAR_MODES):
        return None
    base, ours, theirs = (_blob_text(root, stages[stage][1]) for stage in (1, 2, 3))
    if base is None or ours is None or theirs is None:
        return None
    if apply_text(path, base)[0] != ours:
        return None
    return apply_text(path, theirs)[0]


def resolve_unmerged(root: Path) -> tuple[list[str], list[str]]:
    """Resolve and stage the scope-only conflicts. Returns ``(resolved, left)`` path lists."""
    resolved: list[str] = []
    left: list[str] = []
    for path, stages in unmerged_stages(root).items():
        text = _resolvable(root, path, stages)
        if text is None:
            left.append(path)
            continue
        (root / path).write_bytes(text.encode("utf-8"))
        if _git(root, "add", "--", path).returncode != 0:
            left.append(path)
            continue
        resolved.append(path)
    return resolved, left


_USAGE = (
    "usage: rewrite_package_scope.py [--root DIR] --check | --apply | --resolve-unmerged\n"
    "  --check             exit 1 naming PATH:LINE for every leaked @clawdi/<workspace> reference\n"
    "  --apply             rewrite those references to @iforge/<workspace> in place\n"
    "  --resolve-unmerged  take merge conflicts that are only the scope rewrite"
)


def main(argv: list[str]) -> int:
    args = list(argv)
    root = DEFAULT_ROOT
    if "--root" in args:
        position = args.index("--root")
        if position + 1 >= len(args):
            raise SystemExit(_USAGE)
        root = Path(args[position + 1])
        del args[position : position + 2]
    mode = args[0] if len(args) == 1 else ""
    try:
        if mode == "--check":
            status, output = run_check(root)
            print(output)
            return status
        if mode == "--apply":
            print(run_apply(root))
            return 0
        if mode == "--resolve-unmerged":
            resolved, left = resolve_unmerged(root)
            for path in resolved:
                print(f"resolved {path}")
            for path in left:
                print(f"left {path}")
            print(f"scope-resolve resolved={len(resolved)} left={len(left)}")
            return 0
    except ScopeError as error:
        raise SystemExit(f"rewrite package scope failed: {error}") from error
    raise SystemExit(_USAGE)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
