"""merge upstream clawdi 1967 and iforge billing

Revision ID: 1426f804ee66
Revises: 5b8e2d4f9a17, e6b4d2a8c913
Create Date: 2026-12-10 04:21:18.478750

"""

from collections.abc import Sequence

# revision identifiers, used by Alembic.
revision: str = "1426f804ee66"
down_revision: str | Sequence[str] | None = ("5b8e2d4f9a17", "e6b4d2a8c913")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    pass


def downgrade() -> None:
    """Downgrade schema."""
    pass
