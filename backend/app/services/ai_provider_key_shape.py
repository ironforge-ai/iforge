"""What a provider API key must look like before it is stored or handed out.

The rule is data in ``packages/shared/src/native-ai-providers.json``; the web reads the same
table through ``nativeApiKeyProblem``. No provider is called.
"""

from __future__ import annotations

import re
from urllib.parse import urlsplit

from fastapi import HTTPException, status

from app.models.ai_provider import AiProvider
from app.schemas.ai_provider import AiProviderResponse, AiProviderUpsert
from app.schemas.native_provider import NativeProvider, native_provider, native_providers

# Visible ASCII: a key travels in an HTTP header, so anything else is a copying mistake.
_KEY_RE = re.compile(r"[\x21-\x7e]+")
_MIN_CHARS_AFTER_PREFIX = 8


def require_key_shape(
    provider: AiProvider | AiProviderUpsert | AiProviderResponse, key: str
) -> str:
    """Return the key to use, or raise 422 ``provider_key_invalid`` without quoting it.

    A first-party endpoint takes one unbroken key, and the space around it is dropped. A custom
    base URL is the owner's own server, so its key is left exactly as typed.
    """
    entries = _first_party_entries(provider)
    if not entries:
        return key
    typed = key.strip()
    unbroken = _KEY_RE.fullmatch(typed) is not None
    prefix = next((entry.api_key_prefix for entry in entries if entry.api_key_prefix), None)
    if prefix is not None:
        long_enough = len(typed) >= len(prefix) + _MIN_CHARS_AFTER_PREFIX
        if not (unbroken and long_enough and typed.startswith(prefix)):
            raise _refusal(
                f"OpenRouter keys start with {prefix}. Copy the whole key and try again."
            )
    elif not unbroken:
        raise _refusal("The key has a space or a line break in it. Copy it again and retry.")
    return typed


def _first_party_entries(
    provider: AiProvider | AiProviderUpsert | AiProviderResponse,
) -> list[NativeProvider]:
    if provider.configuration_mode == "native":
        return [native_provider(provider.native_provider, provider.native_variant)]
    # Other modes are judged by where the key would be sent, however the URL is spelled.
    host = _host(provider.base_url)
    return [entry for entry in native_providers() if _host(entry.base_url) == host]


def _host(url: str) -> str:
    return (urlsplit(url).hostname or "").rstrip(".")


def _refusal(message: str) -> HTTPException:
    return HTTPException(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        {"code": "provider_key_invalid", "message": message},
    )
