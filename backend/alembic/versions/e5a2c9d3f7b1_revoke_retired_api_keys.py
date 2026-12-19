"""Revoke every API key issued under the retired `clawdi_` prefix.

D-23 (settled by the user): the API-key prefix moves to `iforge_` in one cutover. Revoke and
reissue, no dual-prefix acceptance. 06.5.10-17 changed `API_KEY_PREFIX`, so the validator no
longer accepts a `clawdi_` key whatever its row says; this migration also sets `revoked_at` on
those rows, so the table agrees with the validator and a key listing shows them as revoked.

The match is on `key_prefix`, the first 16 characters of the raw key, which `_generate()`
stored for every key since the table was created. A row that is already revoked keeps its
original `revoked_at`, so the revocation history is not rewritten. The underscore is escaped:
an unescaped `_` is a one-character wildcard and would also revoke a prefix such as `clawdiX`.

The migration is one-way by decision. Tenants are recreated and test users log in again in plan
06.5.10-22's window (D-07, dev and stage users are disposable), so no row is backfilled.

Revision ID: e5a2c9d3f7b1
Revises: d4f1b8a2c6e3
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "e5a2c9d3f7b1"
down_revision: str | Sequence[str] | None = "d4f1b8a2c6e3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        sa.text(
            r"UPDATE api_keys SET revoked_at = now() "
            r"WHERE key_prefix LIKE 'clawdi\_%' ESCAPE '\' AND revoked_at IS NULL"
        )
    )


def downgrade() -> None:
    """Do nothing: a revocation is not undone (D-23).

    The keys were minted under a prefix the validator no longer accepts, so clearing
    `revoked_at` would only make the table lie about rows that cannot authenticate. The plan
    06.5.10-06 step 02 snapshot is the production rollback.
    """
