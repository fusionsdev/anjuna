-- Only an owner can mint a builder credential with the Fast Mode capability.
ALTER TABLE builder_keys ADD COLUMN fast_install INTEGER NOT NULL DEFAULT 0 CHECK (fast_install IN (0, 1));

-- A receipt pins the immutable version, intended brand and caller of a published import.
CREATE TABLE fast_template_imports (
  import_id           TEXT PRIMARY KEY,
  builder_key_id      TEXT NOT NULL REFERENCES builder_keys(key_id),
  template_version_id TEXT NOT NULL REFERENCES template_versions(template_version_id),
  domain              TEXT NOT NULL,
  brand_name          TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  UNIQUE (builder_key_id, template_version_id, domain, brand_name)
);
