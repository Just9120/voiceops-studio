"""Add opt-in source cleanup, managed receipt and audio history metadata."""
from alembic import op
import sqlalchemy as sa

revision = "0049_file_result_lifecycle"
down_revision = "0048_history_selection"
branch_labels = None
depends_on = None
release_safety = "additive"

FIELDS = {
    "sources": (("result_cleanup_policy", sa.String(20)),),
    "audio_preparation_jobs": (
        ("terminal_dismissed_at", sa.DateTime(timezone=True)),
        ("download_receipt_id", sa.String(36)),
        ("download_receipt_expires_at", sa.DateTime(timezone=True)),
        ("device_saved_at", sa.DateTime(timezone=True)),
        ("drive_saved_at", sa.DateTime(timezone=True)),
    ),
}


def upgrade():
    inspector = sa.inspect(op.get_bind())
    for table, fields in FIELDS.items():
        existing = {column["name"] for column in inspector.get_columns(table)}
        for name, type_ in fields:
            if name not in existing:
                op.add_column(table, sa.Column(name, type_, nullable=True))


def downgrade():
    # A rehearsal can downgrade an unused schema. After the feature has
    # persisted receipts, policy or history choices, recovery is forward-only.
    for table, fields in FIELDS.items():
        columns = [sa.column(name, type_) for name, type_ in fields]
        relation = sa.table(table, *columns)
        if op.get_bind().execute(sa.select(1).select_from(relation).where(
            sa.or_(*(column.is_not(None) for column in relation.c)),
        ).limit(1)).first():
            raise RuntimeError("File lifecycle decisions require backup before reverting this migration")
    for table, fields in reversed(tuple(FIELDS.items())):
        for name, _ in reversed(fields):
            op.drop_column(table, name)
