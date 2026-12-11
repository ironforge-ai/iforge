"""PostHog Cloud US pins for the iforge project (D-12, D-13)."""

from pathlib import Path

from app.core import posthog
from app.core.config import Settings, settings


def test_posthog_host_defaults_to_us_cloud():
    assert Settings.model_fields["posthog_host"].default == "https://us.i.posthog.com"


def test_posthog_key_has_no_committed_default():
    assert Settings.model_fields["posthog_api_key"].default == ""


def test_capture_with_empty_key_is_a_noop(monkeypatch):
    monkeypatch.setattr(settings, "posthog_api_key", "")
    monkeypatch.setattr(posthog, "_posthog_client", None)
    assert posthog._get_posthog_client() is None
    assert (
        posthog.capture_event("user_enrolled", distinct_id="user_fixture", event_key="fixture")
        is False
    )


def test_deploy_config_lists_posthog_key_as_secret():
    deploy = Path(__file__).resolve().parents[2] / "config" / "deploy.yml"
    # deploy.yml is Kamal ERB-templated, so read the env.secret list textually.
    secret_names: list[str] = []
    in_env = in_secret = False
    for line in deploy.read_text().splitlines():
        if line.startswith("env:"):
            in_env, in_secret = True, False
        elif in_env and line and not line.startswith(" "):
            in_env = in_secret = False
        elif in_env and line.startswith("  ") and not line.startswith("   "):
            in_secret = line.strip() == "secret:"
        elif in_secret and line.strip().startswith("- "):
            secret_names.append(line.strip()[2:].strip())
    assert "POSTHOG_API_KEY" in secret_names
