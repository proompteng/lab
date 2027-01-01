-- Load only independently verified, unreferenced captures. Unlisted captures stay live.
CREATE TEMP TABLE approved_native_retirements (
  capture_id text PRIMARY KEY,
  epoch_hash text NOT NULL,
  end_status text NOT NULL,
  final_hash text NOT NULL,
  durable bigint NOT NULL,
  observed bigint NOT NULL,
  chunks bigint NOT NULL,
  bytes bigint NOT NULL,
  ordered_content_sha256 text NOT NULL,
  research_sha256 text NOT NULL,
  evidence_sha256 text NOT NULL
);
