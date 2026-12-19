"""Rename the channel-message dedup marker key `clawdi_system` to `iforge_system`.

06.5.10-18 (D-07, settled): `channel_messages.payload` carries a marker key that the Telegram
and Discord unpaired-tutorial cooldown matches with `payload @> {"<key>": <marker>}`. The code
now reads and writes `iforge_system`, so rows written before it keep their cooldown only if the
key is renamed in place. The key moves and its value is kept; no alias reads the retired key.

Only object payloads that carry the retired key are touched (`jsonb_typeof(...) = 'object'`
keeps an array that happens to hold the same string out of it), so the statement is idempotent:
after the first pass nothing matches. A payload that already holds the new key is left alone by
the `?` test on the old key; one that holds both gets the retired key's value, as the writer
only ever sets one of them.

Revision ID: f6b3d1e8a4c2
Revises: e5a2c9d3f7b1
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "f6b3d1e8a4c2"
down_revision: str | Sequence[str] | None = "e5a2c9d3f7b1"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

RETIRED_KEY = "clawdi_system"
CURRENT_KEY = "iforge_system"


def _rename(old: str, new: str) -> None:
    # Both names are module constants, never input, so they are written into the statement as
    # literals: a bind parameter beside `->` leaves its type ambiguous under asyncpg.
    op.execute(
        sa.text(
            "UPDATE channel_messages "
            f"SET payload = (payload - '{old}') || jsonb_build_object('{new}', payload -> '{old}') "
            f"WHERE jsonb_typeof(payload) = 'object' AND payload ? '{old}'"
        )
    )


def upgrade() -> None:
    _rename(RETIRED_KEY, CURRENT_KEY)


def downgrade() -> None:
    _rename(CURRENT_KEY, RETIRED_KEY)
