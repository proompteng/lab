DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM ofz.platform_commands WHERE NOT completed) THEN
        RAISE EXCEPTION 'complete platform commands before execution result recovery migration';
    END IF;
END $$;
ALTER TABLE ofz.platform_schema_version DROP CONSTRAINT platform_schema_version_version_check;
ALTER TABLE ofz.platform_schema_version ADD CHECK (version IN (1, 2, 3, 4, 5, 6, 7, 8, 9));

ALTER TABLE ofz.platform_executions
    ADD COLUMN canonical_input_hash bytea CHECK (canonical_input_hash IS NULL OR octet_length(canonical_input_hash) = 32),
    ADD COLUMN writer_workspace_uid uuid,
    ADD COLUMN attempt_generation bigint CHECK (attempt_generation IS NULL OR attempt_generation > 0),
    ADD COLUMN result_ref text CHECK (result_ref IS NULL OR result_ref ~ '^[A-Za-z0-9_-]{43}$'),
    ADD COLUMN result_content_type text CHECK (result_content_type IS NULL OR octet_length(result_content_type) BETWEEN 1 AND 256),
    ADD COLUMN result_byte_length integer CHECK (result_byte_length IS NULL OR result_byte_length BETWEEN 0 AND 262144),
    ADD COLUMN result_expires_at_ms bigint CHECK (result_expires_at_ms IS NULL OR result_expires_at_ms > 0);
GRANT UPDATE (result_ref, result_content_type, result_byte_length, result_expires_at_ms)
    ON ofz.platform_executions TO ofz_api;

CREATE TABLE ofz.platform_writer_fences (
    workspace_id uuid NOT NULL,
    writer_workspace_uid uuid NOT NULL,
    client_service text NOT NULL CHECK (octet_length(client_service) BETWEEN 1 AND 128),
    owner_kind text NOT NULL CHECK (owner_kind IN ('human', 'workload')),
    owner_id text NOT NULL CHECK (octet_length(owner_id) BETWEEN 1 AND 512),
    highest_generation bigint NOT NULL CHECK (highest_generation > 0),
    updated_at_ms bigint NOT NULL DEFAULT ofz.now_ms(),
    PRIMARY KEY (workspace_id, writer_workspace_uid, client_service, owner_kind, owner_id)
);
REVOKE ALL ON ofz.platform_writer_fences FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON ofz.platform_writer_fences TO ofz_api;

CREATE TABLE ofz.platform_execution_results (
    operation_id uuid PRIMARY KEY REFERENCES ofz.platform_executions(operation_id),
    workspace_id uuid NOT NULL,
    owner_kind text NOT NULL CHECK (owner_kind IN ('human', 'workload')),
    owner_id text NOT NULL CHECK (octet_length(owner_id) BETWEEN 1 AND 512),
    client_service text NOT NULL CHECK (octet_length(client_service) BETWEEN 1 AND 128),
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    result_hash bytea NOT NULL CHECK (octet_length(result_hash) = 32),
    result_ref text NOT NULL UNIQUE CHECK (result_ref ~ '^[A-Za-z0-9_-]{43}$'),
    result_ref_hash bytea NOT NULL UNIQUE CHECK (octet_length(result_ref_hash) = 32),
    content_type text NOT NULL CHECK (octet_length(content_type) BETWEEN 1 AND 256),
    byte_length integer NOT NULL CHECK (byte_length BETWEEN 0 AND 262144),
    sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 28 AND 262172),
    created_at_ms bigint NOT NULL DEFAULT ofz.now_ms(),
    expires_at_ms bigint NOT NULL CHECK (expires_at_ms > created_at_ms)
);
CREATE INDEX platform_execution_results_expiry
    ON ofz.platform_execution_results (expires_at_ms);
CREATE INDEX platform_execution_results_workspace
    ON ofz.platform_execution_results (workspace_id, expires_at_ms);
REVOKE ALL ON ofz.platform_execution_results FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON ofz.platform_execution_results TO ofz_api;
