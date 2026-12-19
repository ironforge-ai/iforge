"""Move persisted backend<->runtime wire ids to the iforge spelling.

D-19 (b) / D-16: the schema ids, the Files token audience prefix and the managed egress
placeholder that the backend produces or validates were renamed in 06.5.10-15. D-07: the move is
a one-time data migration, not a reader alias, and it ships in the same release as the
validators that stop accepting the retired spellings, so no stored row is ever invalid for the
running code.

Only JSON string values are rewritten. A retired token is matched where a JSON string STARTS (a
double quote that is not itself escaped, directly followed by the token), so a value that merely
contains the token inside a longer word, or after an escaped quote inside a longer string, is
left alone. A schema id must also END the string. The Files audience and its `requiredGroup`
both continue past the audience prefix, and the derived MCP placeholders continue past the
placeholder, so those two are prefix matches.

`_IDEMPOTENCY_KEY_DERIVATION_DOMAIN` (backend/app/services/hosted_runtime_secrets.py) is not a
stored value and is deliberately not renamed: changing it changes derived keys (ASVS V6).

The migration is one-way in effect: the plan 06.5.10-06 step 02 snapshot is the production
rollback. `downgrade` restores the retired spellings for development databases only.

Revision ID: d4f1b8a2c6e3
Revises: c3e9a7f1d2b4
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "d4f1b8a2c6e3"
down_revision: str | Sequence[str] | None = "c3e9a7f1d2b4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# (retired, current, whole_string). `whole_string` is False for the two values that continue past
# the token inside the same JSON string.
RUNTIME_MAPPINGS: tuple[tuple[str, str, bool], ...] = (
    ("clawdi.hostedRuntimeObserved.v2", "iforge.hostedRuntimeObserved.v2", True),
    ("clawdi.hosted-runtime.manifest.v1", "iforge.hosted-runtime.manifest.v1", True),
    ("clawdi.hosted-runtime.manifest.v2", "iforge.hosted-runtime.manifest.v2", True),
    ("clawdi.hosted-runtime.bundle.v2", "iforge.hosted-runtime.bundle.v2", True),
    ("clawdi.runtimeStateCleanupReceipt.v1", "iforge.runtimeStateCleanupReceipt.v1", True),
    ("clawdi-files:", "iforge-files:", False),
    ("clawdi-egress-placeholder", "iforge-egress-placeholder", False),
)

# The WhatsApp provider ids ride in channel_messages.payload, the durable inbox the sidecar pump
# drains; an undelivered row written before the release would otherwise be refused as malformed.
CHANNEL_MAPPINGS: tuple[tuple[str, str, bool], ...] = (
    ("clawdi.whatsappBaileysProviderEvent.v1", "iforge.whatsappBaileysProviderEvent.v1", True),
    ("clawdi.whatsappBaileysProviderMessage.v1", "iforge.whatsappBaileysProviderMessage.v1", True),
)

# (table, JSONB columns that can hold a wire id, mappings). The runtime tables' column lists are
# pinned against the ORM models by tests/test_iforge_runtime_wire_ids_migration.py. The
# `*_high_waters` columns hold counters, and v2_runtime_observation_heads has no JSONB column.
TARGETS: tuple[tuple[str, tuple[str, ...], tuple[tuple[str, str, bool], ...]], ...] = (
    (
        "hosted_runtime_states",
        (
            "locale",
            "system",
            "egress_engine",
            "companions",
            "runtimes",
            "live_sync",
            "recovery",
            "egress_profiles",
            "mcp",
            "skills",
            "tools",
        ),
        RUNTIME_MAPPINGS,
    ),
    ("hosted_runtime_config_observations", ("diagnostics",), RUNTIME_MAPPINGS),
    ("v2_runtime_observation_inbox", ("diagnostics",), RUNTIME_MAPPINGS),
    (
        "v2_runtime_environment_fences",
        ("retirement_receipt", "runtime_state_cleanup_receipt"),
        RUNTIME_MAPPINGS,
    ),
    ("channel_messages", ("payload",), CHANNEL_MAPPINGS),
)


def _pattern(token: str, whole_string: bool) -> str:
    """A Postgres ARE matching `token` where a JSON string starts (and ends, if whole).

    `(?<!\\)"` is a double quote not preceded by a backslash, so an escaped quote inside a longer
    string never anchors a match. Every token holds only letters, digits, `.`, `-` and `:`; only
    the dot needs escaping.
    """
    pattern = '(?<!\\\\)"' + token.replace(".", "\\.")
    return pattern + '"' if whole_string else pattern


def _replacement(token: str, whole_string: bool) -> str:
    return f'"{token}"' if whole_string else f'"{token}'


def _apply(*, upgrade: bool) -> None:
    for table, columns, mappings in TARGETS:
        pairs = tuple(
            (source, target, whole) if upgrade else (target, source, whole)
            for source, target, whole in mappings
        )
        params: dict[str, str] = {
            "matcher": "|".join(_pattern(source, whole) for source, _target, whole in pairs)
        }
        for index, (source, target, whole) in enumerate(pairs):
            params[f"pattern{index}"] = _pattern(source, whole)
            params[f"target{index}"] = _replacement(target, whole)
        for column in columns:
            expression = f'"{column}"::text'
            for index in range(len(pairs)):
                expression = f"regexp_replace({expression}, :pattern{index}, :target{index}, 'g')"
            op.execute(
                sa.text(
                    f'UPDATE "{table}" SET "{column}" = ({expression})::jsonb '
                    f'WHERE "{column}"::text ~ :matcher'
                ).bindparams(**params)
            )


def upgrade() -> None:
    _apply(upgrade=True)


def downgrade() -> None:
    _apply(upgrade=False)
