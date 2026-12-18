"""Text pins of the Kamal configs: config/deploy.yml (the backend) and config/deploy.web.yml.

Docker's published ports bypass the host firewall, so the addresses kamal-proxy publishes 80 and
443 on decide what is reachable. With a `proxy.run` block Kamal ignores `kamal proxy boot_config`,
so the bind must live in that block. These cases read the config as text (it is ERB, not plain
YAML until Kamal renders it), so an edit that drops or widens the bind fails without Docker.
scripts/test-kamal-proxy-bind-render.sh proves the same contract with Kamal's own render, in two
forms: with no argument for config/deploy.yml, and with `config/deploy.web.yml` for the dashboard.

config/deploy.web.yml is the dashboard (`apps/web`, hosted build) as its own Kamal service. The
dashboard cases pin what keeps it apart from the backend service in the same checkout: its own
secrets path, hooks directory and `IFORGE_WEB_DEPLOY_*` env names, and its two server secrets.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
DEPLOY_CONFIG = REPO_ROOT / "config" / "deploy.yml"
WEB_DEPLOY_CONFIG = REPO_ROOT / "config" / "deploy.web.yml"
DEPLOY_CONFIGS = [DEPLOY_CONFIG, WEB_DEPLOY_CONFIG]


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _strip_comment(line: str) -> str:
    stripped = line.lstrip(" ")
    if stripped.startswith("#"):
        return ""
    if " #" in line:
        line = line[: line.index(" #")]
    return line.rstrip()


def _config_lines(path: Path) -> list[str]:
    """The config's non-blank, comment-free lines, indentation kept."""
    assert path.is_file(), f"{path.relative_to(REPO_ROOT)} does not exist"
    lines = [_strip_comment(line) for line in path.read_text(encoding="utf-8").splitlines()]
    return [line for line in lines if line.strip()]


def top_level_block(lines: list[str], key: str) -> list[str]:
    """The lines nested under a top-level `key:`; empty when the key is absent."""
    if f"{key}:" not in lines:
        return []
    block: list[str] = []
    for line in lines[lines.index(f"{key}:") + 1 :]:
        if _indent(line) == 0:
            break
        block.append(line)
    return block


def top_level_scalar(lines: list[str], key: str) -> str | None:
    """The value of a top-level `key: value` line, quotes removed; None when absent."""
    for line in lines:
        if _indent(line) == 0 and line.startswith(f"{key}:"):
            return line.split(":", 1)[1].strip().strip("\"'")
    return None


def _list_items(children: list[str]) -> list[str]:
    return [item.removeprefix("- ").strip().strip("\"'") for item in children]


def proxy_run_block(text: str | None = None) -> list[str]:
    """The lines under the `run:` key of the top-level `proxy:` key, comments dropped.

    Lines keep their indentation so the caller can read nesting. Blank and comment lines are
    removed; a trailing ` # ...` comment is cut off.
    """
    if text is None:
        text = DEPLOY_CONFIG.read_text(encoding="utf-8")
    lines = [_strip_comment(line) for line in text.splitlines()]
    lines = [line for line in lines if line.strip()]

    start = lines.index("proxy:")
    proxy: list[str] = []
    for line in lines[start + 1 :]:
        if _indent(line) == 0:
            break
        proxy.append(line)

    child_indent = min(_indent(line) for line in proxy)
    runs = [i for i, line in enumerate(proxy) if line == " " * child_indent + "run:"]
    assert len(runs) == 1, f"proxy: holds {len(runs)} `run:` keys"

    block: list[str] = []
    for line in proxy[runs[0] + 1 :]:
        if _indent(line) <= child_indent:
            break
        block.append(line)
    assert block, "proxy.run is empty"
    return block


def _key_children(block: list[str], key: str) -> list[list[str]]:
    """For every direct `key:` in the block, the lines nested under it."""
    key_indent = min(_indent(line) for line in block)
    found: list[list[str]] = []
    for i, line in enumerate(block):
        if line == " " * key_indent + f"{key}:":
            children: list[str] = []
            for child in block[i + 1 :]:
                nested = _indent(child) > key_indent
                same_level_item = _indent(child) == key_indent and child.lstrip().startswith("- ")
                if not (nested or same_level_item):
                    break
                children.append(child.strip())
            found.append(children)
    return found


def _proxy_run_block_of(path: Path) -> list[str]:
    assert path.is_file(), f"{path.relative_to(REPO_ROOT)} does not exist"
    return proxy_run_block(path.read_text(encoding="utf-8"))


@pytest.mark.parametrize("path", DEPLOY_CONFIGS, ids=lambda path: path.name)
def test_kamal_proxy_is_pinned_to_loopback(path: Path) -> None:
    block = _proxy_run_block_of(path)

    binds = _key_children(block, "bind_ips")
    assert len(binds) == 1, f"proxy.run holds {len(binds)} `bind_ips:` keys, expected 1"
    assert all(item.startswith("- ") for item in binds[0]), f"bind_ips is not a list: {binds[0]}"
    items = [item.removeprefix("- ").strip().strip("\"'") for item in binds[0]]
    assert items == ["127.0.0.1"], f"proxy.run.bind_ips is {items}"


@pytest.mark.parametrize("path", DEPLOY_CONFIGS, ids=lambda path: path.name)
def test_the_proxy_run_block_keeps_its_log_hardening(path: Path) -> None:
    block = _proxy_run_block_of(path)
    key_indent = min(_indent(line) for line in block)
    direct = [line.strip() for line in block if _indent(line) == key_indent]

    assert 'log_max_size: ""' in direct, direct
    options = _key_children(block, "options")
    assert len(options) == 1, f"proxy.run holds {len(options)} `options:` keys"
    assert "log-driver: none" in options[0], options[0]


def _web_lines() -> list[str]:
    return _config_lines(WEB_DEPLOY_CONFIG)


def test_the_dashboard_config_is_its_own_kamal_service() -> None:
    lines = _web_lines()

    assert top_level_scalar(lines, "service") == "iforge-web"
    assert top_level_scalar(lines, "image") == "ironforge-ai/iforge-web-hosted"
    assert top_level_scalar(lines, "minimum_version") == "2.12.0"
    assert top_level_scalar(lines, "secrets_path") == ".kamal/secrets.web"
    assert top_level_scalar(lines, "hooks_path") == ".kamal/hooks.web"
    assert [line.strip() for line in top_level_block(lines, "logging")] == ["driver: journald"]
    for key in ("accessories", "volumes", "aliases"):
        assert f"{key}:" not in lines, f"the dashboard config holds a top-level `{key}:` key"


def test_the_dashboard_proxy_serves_cloud_on_3000_and_healthchecks_sign_in() -> None:
    proxy = top_level_block(_web_lines(), "proxy")
    direct = [line.strip() for line in proxy if _indent(line) == min(map(_indent, proxy))]

    assert _list_items(_key_children(proxy, "hosts")[0]) == ["cloud.iforge.dev"]
    assert "app_port: 3000" in direct
    assert "forward_headers: true" in direct
    assert "responses: false" in _key_children(proxy, "buffering")[0]
    assert "path: /sign-in" in _key_children(proxy, "healthcheck")[0]
    ssl = " ".join(_key_children(proxy, "ssl")[0])
    assert "CLOUDFLARE_ORIGIN_CERT" in ssl
    assert "CLOUDFLARE_ORIGIN_KEY" in ssl


def test_the_dashboard_server_env_is_its_two_secrets_and_its_origin() -> None:
    env = top_level_block(_web_lines(), "env")
    hosts = _list_items(_key_children(top_level_block(_web_lines(), "proxy"), "hosts")[0])
    assert len(hosts) == 1

    clear = _key_children(env, "clear")
    assert len(clear) == 1
    assert clear[0] == [f'IFORGE_DASHBOARD_ORIGINS: "https://{hosts[0]}"'], clear[0]
    secrets = _key_children(env, "secret")
    assert len(secrets) == 1
    assert _list_items(secrets[0]) == ["CLERK_SECRET_KEY", "VITE_SENTRY_DSN"]


def test_the_dashboard_config_reads_its_host_from_its_own_env_names() -> None:
    assert WEB_DEPLOY_CONFIG.is_file(), "config/deploy.web.yml does not exist"
    text = WEB_DEPLOY_CONFIG.read_text(encoding="utf-8")

    assert 'ENV.fetch("IFORGE_WEB_DEPLOY_HOST")' in text
    assert 'ENV.fetch("IFORGE_WEB_DEPLOY_SSH_USER")' in text
    assert 'ENV["IFORGE_WEB_DEPLOY_SSH_PROXY_COMMAND"]' in text
    # The backend config's bare names must never be read here: a shared shell would aim a
    # dashboard deploy at the backend host.
    assert not re.search(r"""ENV(\.fetch\(|\[)["']DEPLOY_(HOST|SSH_PROXY_COMMAND)["']""", text)
    servers = top_level_block(_web_lines(), "servers")
    role_names = [line.strip() for line in servers if _indent(line) == min(map(_indent, servers))]
    assert role_names == ["web:"], role_names


def test_the_dashboard_config_names_no_address_or_planning_id() -> None:
    assert WEB_DEPLOY_CONFIG.is_file(), "config/deploy.web.yml does not exist"
    text = WEB_DEPLOY_CONFIG.read_text(encoding="utf-8")

    addresses = [a for a in re.findall(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", text) if a != "127.0.0.1"]
    assert addresses == []
    assert re.findall(r"G-\d{2}|D-\d{2}|\b06\.\d", text) == []


def test_the_dashboard_secrets_files_are_gitignored() -> None:
    assert WEB_DEPLOY_CONFIG.is_file(), "config/deploy.web.yml does not exist"
    ignored = (REPO_ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()

    assert ".kamal/secrets.web*" in ignored


def test_no_destination_config_exists() -> None:
    assert WEB_DEPLOY_CONFIG.is_file(), "config/deploy.web.yml does not exist"
    for name in ("deploy.production.yml", "deploy.web.production.yml"):
        assert not (REPO_ROOT / "config" / name).exists(), name


def test_workload_signing_secrets_are_named() -> None:
    """06.5.7 D-01: production can issue workload tokens only if the backend is handed a signing
    key. The config names the two secrets and the iforge issuer; no value is ever in this repo."""
    env = top_level_block(_config_lines(DEPLOY_CONFIG), "env")
    clear = _key_children(env, "clear")
    secrets = _key_children(env, "secret")
    assert len(clear) == 1 and len(secrets) == 1
    secret_names = _list_items(secrets[0])

    for name in ("PLATFORM_WORKLOAD_SIGNING_KEY_REFS", "PLATFORM_WORKLOAD_SIGNING_KEY_PEM"):
        assert name in secret_names, f"env.secret does not name {name}"
        assert not any(line.startswith(f"{name}:") for line in clear[0]), (
            f"{name} must not be a clear env value"
        )
    assert "PLATFORM_WORKLOAD_ISSUER: iforge-cloud-platform" in clear[0]
