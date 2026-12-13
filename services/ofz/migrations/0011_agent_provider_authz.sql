DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM ofz.platform_commands WHERE NOT completed) THEN
        RAISE EXCEPTION 'complete platform commands before agent provider authorization migration';
    END IF;
END $$;
ALTER TABLE ofz.platform_schema_version DROP CONSTRAINT platform_schema_version_version_check;
ALTER TABLE ofz.platform_schema_version ADD CHECK (version IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10));

CREATE TABLE ofz.principal_bindings (
    issuer_namespace text NOT NULL CHECK (issuer_namespace IN ('kubernetes', 'oidc')),
    principal text NOT NULL CHECK (char_length(principal) BETWEEN 1 AND 256),
    human_id text NOT NULL CHECK (char_length(human_id) = 64),
    enabled boolean NOT NULL DEFAULT true,
    reason text NOT NULL DEFAULT '',
    updated_by text NOT NULL CHECK (char_length(updated_by) BETWEEN 1 AND 256),
    updated_at_ms bigint NOT NULL DEFAULT ofz.now_ms(),
    PRIMARY KEY (issuer_namespace, principal)
);
CREATE INDEX principal_bindings_human ON ofz.principal_bindings (human_id) WHERE enabled;

CREATE TABLE ofz.agent_provider_grants (
    id uuid PRIMARY KEY,
    operation_id uuid NOT NULL UNIQUE,
    subject_kind text NOT NULL CHECK (subject_kind IN ('agent_run', 'swarm')),
    namespace text NOT NULL CHECK (char_length(namespace) BETWEEN 1 AND 63),
    resource_name text NOT NULL CHECK (char_length(resource_name) BETWEEN 1 AND 253),
    resource_uid text NOT NULL CHECK (char_length(resource_uid) BETWEEN 1 AND 128),
    issuer_human_id text NOT NULL CHECK (char_length(issuer_human_id) = 64),
    originating_principal text NOT NULL CHECK (char_length(originating_principal) BETWEEN 1 AND 256),
    provider_resource_id text NOT NULL CHECK (char_length(provider_resource_id) BETWEEN 1 AND 256),
    provider_account text NOT NULL CHECK (char_length(provider_account) BETWEEN 1 AND 256),
    allowed_agents jsonb NOT NULL,
    allowed_models jsonb NOT NULL,
    allowed_actions jsonb NOT NULL,
    expires_at_ms bigint NOT NULL,
    recovery_generation bigint NOT NULL CHECK (recovery_generation > 0),
    revoked boolean NOT NULL DEFAULT false,
    revoked_at_ms bigint,
    revoked_reason text,
    created_at_ms bigint NOT NULL DEFAULT ofz.now_ms(),
    UNIQUE (subject_kind, namespace, resource_uid, provider_resource_id, provider_account)
);
CREATE INDEX agent_provider_grants_subject
    ON ofz.agent_provider_grants (subject_kind, namespace, resource_uid)
    WHERE NOT revoked;
CREATE INDEX agent_provider_grants_issuer
    ON ofz.agent_provider_grants (issuer_human_id, expires_at_ms)
    WHERE NOT revoked;

CREATE TABLE ofz.agent_provider_leases (
    id uuid PRIMARY KEY,
    grant_id uuid NOT NULL REFERENCES ofz.agent_provider_grants(id),
    operation_id uuid NOT NULL UNIQUE,
    lease_kind text NOT NULL CHECK (lease_kind IN ('swarm_member', 'launch_receipt')),
    namespace text NOT NULL CHECK (char_length(namespace) BETWEEN 1 AND 63),
    swarm_uid text NOT NULL DEFAULT '',
    member_name text NOT NULL DEFAULT '',
    run_name text NOT NULL CHECK (char_length(run_name) BETWEEN 1 AND 253),
    run_uid text NOT NULL DEFAULT '',
    run_nonce text NOT NULL DEFAULT '',
    attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    agent_ref text NOT NULL CHECK (char_length(agent_ref) BETWEEN 1 AND 253),
    provider_resource_id text NOT NULL CHECK (char_length(provider_resource_id) BETWEEN 1 AND 256),
    provider_account text NOT NULL CHECK (char_length(provider_account) BETWEEN 1 AND 256),
    model text NOT NULL DEFAULT '',
    action text NOT NULL CHECK (action IN ('create', 'add', 'model', 'restart', 'resume', 'delegate', 'launch')),
    delegated_by text NOT NULL CHECK (char_length(delegated_by) BETWEEN 1 AND 256),
    expires_at_ms bigint NOT NULL,
    recovery_generation bigint NOT NULL CHECK (recovery_generation > 0),
    revoked boolean NOT NULL DEFAULT false,
    revoked_at_ms bigint,
    bound_at_ms bigint,
    created_at_ms bigint NOT NULL DEFAULT ofz.now_ms()
);
CREATE INDEX agent_provider_leases_grant
    ON ofz.agent_provider_leases (grant_id)
    WHERE NOT revoked;
CREATE INDEX agent_provider_leases_run
    ON ofz.agent_provider_leases (namespace, run_uid)
    WHERE NOT revoked AND run_uid <> '';

REVOKE ALL ON ofz.principal_bindings, ofz.agent_provider_grants, ofz.agent_provider_leases FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON ofz.principal_bindings TO ofz_api;
GRANT SELECT, INSERT ON ofz.agent_provider_grants TO ofz_api;
GRANT UPDATE (revoked, revoked_at_ms, revoked_reason) ON ofz.agent_provider_grants TO ofz_api;
GRANT SELECT, INSERT ON ofz.agent_provider_leases TO ofz_api;
GRANT UPDATE (run_uid, bound_at_ms, revoked, revoked_at_ms) ON ofz.agent_provider_leases TO ofz_api;
