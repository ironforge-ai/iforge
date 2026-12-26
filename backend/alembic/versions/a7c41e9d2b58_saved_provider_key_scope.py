"""Permit a workload grant to read an owner's saved native provider key.

Revision ID: a7c41e9d2b58
Revises: f6b3d1e8a4c2
"""

import sqlalchemy as sa

from alembic import op

revision = "a7c41e9d2b58"
down_revision = "f6b3d1e8a4c2"
branch_labels = None
depends_on = None

_SCOPES = (
    "platform:agents:create",
    "platform:agents:delete",
    "platform:runtime-state:write",
    "platform:provider-environment:repair",
    "platform:keys:mint",
    "platform:keys:revoke",
    "platform:runtime-observations:consume",
    "platform:runtime-environments:retire",
)
_SCOPE = "platform:ai-providers:resolve"


def _constraint(scopes):
    op.create_check_constraint(
        "ck_platform_workload_clients_allowed_scopes",
        "platform_workload_clients",
        "cardinality(allowed_scopes) > 0 AND allowed_scopes <@ ARRAY["
        + ",".join("'" + scope + "'" for scope in scopes)
        + "]::varchar[]",
    )


def upgrade():
    op.drop_constraint("ck_platform_workload_clients_allowed_scopes", "platform_workload_clients")
    _constraint((*_SCOPES, _SCOPE))
    # No client is granted the new authority here. An operator grants it, and can withdraw it.


def downgrade():
    granted = op.get_bind().scalar(
        sa.text(
            "SELECT count(*) FROM platform_workload_clients "
            "WHERE 'platform:ai-providers:resolve' = ANY(allowed_scopes)"
        )
    )
    if granted:
        raise RuntimeError("Revoke saved provider key grants before downgrade")
    op.drop_constraint("ck_platform_workload_clients_allowed_scopes", "platform_workload_clients")
    _constraint(_SCOPES)
