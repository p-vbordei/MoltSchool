"""rate_limit_counters (Workers-only fixed-window rate limiting)

Revision ID: cc94da13b9a5
Revises: b2c3d4e5f6a7
Create Date: 2026-07-20 00:00:00.000000

FastAPI (backend/) enforces its rate limits with an in-process, in-memory
sliding-window log (api/middleware.py::RateLimitMiddleware) — fine for a
single long-lived process, useless for backend-workers, whose Workers
instances are stateless per-request with no shared memory. This table is
that shared state, read/written ONLY by backend-workers/src/ratelimit.ts.
No SQLAlchemy model is registered for it (nothing in the Python backend ever
queries it) — Alembic still owns the schema, per the project's single-owner
rule, it's just that this particular table has no ORM-side consumer.

Two ceilings worth knowing about, both accepted tradeoffs rather than bugs:

1. Fixed-window boundary: a burst straddling a window boundary can let up
   to ~2x the configured limit through in the worst case (see the ponytail
   comment in `upgrade()` below and in ratelimit.ts).
2. Unbounded growth: every (bucket_key, window_start) pair gets its own row,
   forever — this migration adds no TTL, index-based eviction, or cron
   cleanup. `ratelimit.ts::sweepOldCounters` opportunistically deletes rows
   older than 2 hours on ~1% of requests to keep this bounded in the shared
   production DB without a scheduled job. If that ever proves insufficient,
   the upgrade path is a real scheduled cleanup (Workers Cron Trigger or a
   periodic `DELETE ... WHERE window_start < now() - interval '2 hours'`
   run out-of-band).
"""
from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision: str = 'cc94da13b9a5'
down_revision: str | Sequence[str] | None = 'b2c3d4e5f6a7'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    """Upgrade schema."""
    # ponytail: fixed window, not a sliding log — a burst straddling a window
    # boundary can let up to ~2x `limit` through in the worst case. Acceptable
    # ceiling for a dev-mode header-based limiter; upgrade to a sliding-window
    # (extra `prev_count` column, weighted by time-into-window) if that ever
    # matters in practice.
    op.create_table(
        'rate_limit_counters',
        sa.Column('bucket_key', sa.String(length=255), nullable=False),
        sa.Column('window_start', sa.DateTime(timezone=True), nullable=False),
        sa.Column('count', sa.Integer(), nullable=False, server_default='0'),
        sa.PrimaryKeyConstraint('bucket_key', 'window_start', name=op.f('pk_rate_limit_counters')),
    )


def downgrade() -> None:
    """Downgrade schema."""
    op.drop_table('rate_limit_counters')
