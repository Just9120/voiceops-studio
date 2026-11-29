"""Persist owner-selected history visibility without deleting job records."""
from alembic import op
import sqlalchemy as sa

revision = "0048_history_selection"
down_revision = "0047_obs_import"
branch_labels = None
depends_on = None
release_safety = "additive"


def upgrade():
    columns = sa.inspect(op.get_bind()).get_columns("transcription_jobs")
    if not any(column["name"] == "history_hidden_at" for column in columns):
        op.add_column("transcription_jobs", sa.Column("history_hidden_at", sa.DateTime(timezone=True)))


def downgrade():
    jobs = sa.table("transcription_jobs", sa.column("history_hidden_at"))
    hidden = sa.select(1).select_from(jobs).where(jobs.c.history_hidden_at.is_not(None)).limit(1)
    if op.get_bind().execute(hidden).first():
        raise RuntimeError("History visibility selections require backup before reverting this migration")
    op.drop_column("transcription_jobs", "history_hidden_at")
