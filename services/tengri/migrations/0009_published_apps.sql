BEGIN;
ALTER TABLE tengri.schema_version DROP CONSTRAINT schema_version_version_check;
ALTER TABLE tengri.schema_version ADD CONSTRAINT schema_version_version_check CHECK (version BETWEEN 1 AND 9);

-- A published site is independent of a guest, a runtime epoch and private preview leases.
CREATE TABLE tengri.published_apps (
    workspace_uid uuid NOT NULL,
    app_key text NOT NULL CHECK (app_key ~ '^[0-9a-f]{64}$'),
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[0-9a-f]{24}$'),
    name text NOT NULL CHECK (octet_length(name) BETWEEN 1 AND 100),
    revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
    version uuid NOT NULL,
    file_count integer NOT NULL CHECK (file_count BETWEEN 1 AND 128),
    size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 12582912),
    published_at_ms bigint NOT NULL DEFAULT tengri.now_ms(),
    PRIMARY KEY (workspace_uid, app_key)
);
CREATE TABLE tengri.published_files (
    slug text NOT NULL REFERENCES tengri.published_apps(slug) ON DELETE CASCADE,
    path text NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 320),
    revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{64}$'),
    content bytea NOT NULL CHECK (octet_length(content) <= 4194304),
    PRIMARY KEY (slug, path)
);
GRANT SELECT,INSERT,UPDATE,DELETE ON tengri.published_apps,tengri.published_files TO tengri_controller;
COMMIT;
