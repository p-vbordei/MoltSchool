"""artifact body_content_id column (points at artifact_bodies / object store key)

Revision ID: b2c3d4e5f6a7
Revises: a1b2c3d4e5f6
Create Date: 2026-07-20 00:00:00.000000

"""
from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision: str = 'b2c3d4e5f6a7'
down_revision: str | Sequence[str] | None = 'a1b2c3d4e5f6'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    # Nullable: existing rows predate this column and have no recorded body
    # pointer — lexical scoring treats a missing body as empty text (I6 says
    # never fail the query over it).
    op.add_column(
        "artifacts",
        sa.Column("body_content_id", sa.String(length=80), nullable=True),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_column("artifacts", "body_content_id")
