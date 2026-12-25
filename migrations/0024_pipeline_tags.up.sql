-- Migration 0024: Workspace-managed color-coded pipeline tags and pipeline-tag associations.

CREATE TABLE IF NOT EXISTS pipeline_tags (
    id          UUID PRIMARY KEY,
    name        TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 40),
    color       TEXT NOT NULL CHECK (color IN ('blue', 'purple', 'emerald', 'amber', 'rose', 'slate')),
    created_by  UUID NOT NULL REFERENCES users(id),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_tags_name_lower
    ON pipeline_tags (LOWER(name));

CREATE TABLE IF NOT EXISTS pipeline_tag_assignments (
    pipeline_id UUID NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
    tag_id      UUID NOT NULL REFERENCES pipeline_tags(id) ON DELETE CASCADE,
    PRIMARY KEY (pipeline_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_tag_assignments_tag_id
    ON pipeline_tag_assignments (tag_id);
