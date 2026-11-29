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
    op.drop_column("transcription_jobs", "history_hidden_at")
