ALTER TABLE ofz.platform_schema_version DROP CONSTRAINT platform_schema_version_version_check;
ALTER TABLE ofz.platform_schema_version ADD CHECK (version IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11));

ALTER TABLE ofz.archive_state
    ADD COLUMN gap_scan_sequence bigint NOT NULL DEFAULT 0 CHECK (gap_scan_sequence >= 0);
