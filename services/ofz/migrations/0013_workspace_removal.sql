ALTER TABLE ofz.platform_schema_version DROP CONSTRAINT platform_schema_version_version_check;
ALTER TABLE ofz.platform_schema_version ADD CHECK (version IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12));

-- Stop and removal are separate commits. An automatic start from another
-- session must not undo a confirmed deletion while the controller stops the VM.
ALTER TABLE ofz.workspaces
    ADD COLUMN removal_pending boolean NOT NULL DEFAULT false,
    ADD CONSTRAINT removal_requires_stopped_runtime CHECK (NOT removal_pending OR NOT running);
