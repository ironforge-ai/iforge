"""Move persisted hosted CLI package specs to the scoped @iforge/cli package.

D-03: the hosted CLI is published as `@iforge/cli` (D-16 exception: the scoped name, not the
mechanical `iforge@`, which would name an unrelated unscoped package). D-07: the move is a
one-time data migration, not a reader alias, and it ships in the same release as the validator
that stops accepting the retired `clawdi@` spelling, so no stored row is ever invalid for the
running code. The renderer revision is bumped alongside (runtime-source.v6), which makes every
persisted source revision stale and re-rendered on the next poll; nothing here touches
`source_revision`.

The migration is one-way in effect: the plan 06.5.10-06 step 02 snapshot is the production
rollback. `downgrade` restores the retired prefix for development databases only.

Revision ID: c3e9a7f1d2b4
Revises: 1426f804ee66
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "c3e9a7f1d2b4"
down_revision: str | Sequence[str] | None = "1426f804ee66"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_RETIRED_PREFIX = "clawdi@"
_SCOPED_PREFIX = "@iforge/cli@"


def upgrade() -> None:
    # `LIKE` treats `_` and `%` as wildcards; neither occurs in either prefix.
    op.execute(
        sa.text(
            "UPDATE hosted_runtime_states "
            f"SET cli_package_spec = '{_SCOPED_PREFIX}' || substr(cli_package_spec, "
            f"{len(_RETIRED_PREFIX) + 1}) "
            f"WHERE cli_package_spec LIKE '{_RETIRED_PREFIX}%'"
        )
    )


def downgrade() -> None:
    op.execute(
        sa.text(
            "UPDATE hosted_runtime_states "
            f"SET cli_package_spec = '{_RETIRED_PREFIX}' || substr(cli_package_spec, "
            f"{len(_SCOPED_PREFIX) + 1}) "
            f"WHERE cli_package_spec LIKE '{_SCOPED_PREFIX}%'"
        )
    )
