pub mod proompteng {
    pub mod authz {
        pub mod v1 {
            tonic::include_proto!("proompteng.authz.v1");
        }
    }
    pub mod relay {
        pub mod v1 {
            tonic::include_proto!("proompteng.relay.v1");
        }
    }
}
pub use proompteng::{authz::v1 as authz, relay::v1 as relay};
pub mod jwt;
pub mod recovery;
pub mod tls;
pub use recovery::{
    DEFAULT_RESULT_RETENTION_SECS, ExecutionResultRecovery, MAX_PROTECTED_RESULT_BYTES,
    MAX_RESULT_RETENTION_SECS, MIN_RESULT_RETENTION_SECS, RESULT_REFERENCE_LEN, RecoveredExecution,
    ReplayIdentity, ValidatedRecovery, WriterFence, canonical_input_digest,
    canonical_input_digest_hex, canonical_json_bytes, is_canonical_uuid, is_valid_result_reference,
    is_valid_step_id, logical_operation_id, recover_execution, recover_execution_with_subject,
    validate_result_recovery, validate_writer_fence, verify_result_response,
};
pub const MAX_EXECUTION_BODY_BYTES: usize = 65_536;
pub const MAX_RELAY_REQUEST_BYTES: usize = 262_144;
pub fn request<T>(value: T) -> tonic::Request<T> {
    let mut request = tonic::Request::new(value);
    request.metadata_mut().insert(
        "x-ofz-contract-version",
        tonic::metadata::MetadataValue::from_static("1"),
    );
    request.set_timeout(std::time::Duration::from_secs(30));
    request
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionPayload {
    pub operation_id: String,
    pub client_service: String,
    pub connector_id: String,
    pub operation: String,
    pub arguments: serde_json::Value,
    pub binding: Option<authz::PlatformBinding>,
    pub delegation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_recovery: Option<ExecutionResultRecovery>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionLookup {
    pub execution_body: String,
    pub binding: Option<authz::PlatformBinding>,
    pub delegation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconcile: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer_fence: Option<WriterFence>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionResultLookup {
    pub execution_body: String,
    pub result_reference: String,
    pub binding: Option<authz::PlatformBinding>,
    pub delegation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer_fence: Option<WriterFence>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lookup_preserves_exact_execution_bytes_and_cannot_decode_as_dispatch() {
        let original =
            "{\n  \"operationId\": \"original\", \"arguments\": {\"value\": \"\\u00e9\"}\n}";
        let body = serde_json::to_vec(&ExecutionLookup {
            execution_body: original.into(),
            binding: None,
            delegation_id: None,
            reconcile: None,
            writer_fence: None,
        })
        .unwrap();
        let decoded: ExecutionLookup = serde_json::from_slice(&body).unwrap();
        assert_eq!(decoded.execution_body.as_bytes(), original.as_bytes());
        assert!(serde_json::from_slice::<ExecutionPayload>(&body).is_err());
        assert!(serde_json::from_slice::<ExecutionResultLookup>(&body).is_err());
        assert_ne!(body, original.as_bytes());

        let result_body = serde_json::to_vec(&ExecutionResultLookup {
            execution_body: original.into(),
            result_reference: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
            binding: None,
            delegation_id: None,
            writer_fence: None,
        })
        .unwrap();
        assert!(serde_json::from_slice::<ExecutionPayload>(&result_body).is_err());
        assert!(serde_json::from_slice::<ExecutionLookup>(&result_body).is_err());
    }

    #[test]
    fn default_execution_and_lookup_envelopes_omit_optional_recovery_fields() {
        let payload = ExecutionPayload {
            operation_id: "11111111-1111-4111-8111-111111111111".into(),
            client_service: "opencode".into(),
            connector_id: "galactic".into(),
            operation: "status".into(),
            arguments: json!({"namespace": "ofz"}),
            binding: None,
            delegation_id: None,
            result_recovery: None,
        };
        let encoded = serde_json::to_value(&payload).unwrap();
        assert!(encoded.get("resultRecovery").is_none());

        let lookup = ExecutionLookup {
            execution_body: serde_json::to_string(&payload).unwrap(),
            binding: None,
            delegation_id: None,
            reconcile: None,
            writer_fence: None,
        };
        let encoded_lookup = serde_json::to_value(&lookup).unwrap();
        assert!(encoded_lookup.get("reconcile").is_none());
        assert!(encoded_lookup.get("writerFence").is_none());
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            recovery::hex_encode(&recovery::sha256(&[])),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            recovery::hex_encode(&recovery::sha256(&[b"a", b"bc"])),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn logical_operation_id_and_canonical_input_digest_are_deterministic_and_conflict_detecting() {
        let run_uid = "11111111-1111-4111-8111-111111111111";
        let op1 = logical_operation_id(run_uid, "step:start_run").unwrap();
        let op2 = logical_operation_id(run_uid, "step:start_run").unwrap();
        let op3 = logical_operation_id(run_uid, "step:other").unwrap();
        let op4 =
            logical_operation_id("22222222-2222-4222-8222-222222222222", "step:start_run").unwrap();
        assert_eq!(op1, op2);
        assert_ne!(op1, op3);
        assert_ne!(op1, op4);
        assert!(is_canonical_uuid(&op1));
        assert_eq!(&op1[14..15], "8");
        assert!(matches!(&op1[19..20], "8" | "9" | "a" | "b"));
        assert!(logical_operation_id("not-a-uuid", "step").is_err());
        assert!(logical_operation_id("00000000-0000-0000-0000-000000000000", "step").is_err());
        assert!(logical_operation_id(run_uid, "").is_err());
        assert!(logical_operation_id(run_uid, "bad step with spaces").is_err());

        let left = canonical_input_digest_hex(
            "agents",
            "start_run",
            &json!({"tokenBudget": 1000, "task": "run", "nested": {"b": 2, "a": 1}}),
        )
        .unwrap();
        let right = canonical_input_digest_hex(
            "agents",
            "start_run",
            &json!({"nested": {"a": 1, "b": 2}, "task": "run", "tokenBudget": 1000}),
        )
        .unwrap();
        let conflict = canonical_input_digest_hex(
            "agents",
            "start_run",
            &json!({"nested": {"a": 1, "b": 3}, "task": "run", "tokenBudget": 1000}),
        )
        .unwrap();
        assert_eq!(left, right);
        assert_ne!(left, conflict);
    }

    #[test]
    fn result_reference_and_recovery_validation_reject_forged_or_conflicting_inputs() {
        assert!(is_valid_result_reference(
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        ));
        assert!(!is_valid_result_reference(
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB"
        ));
        assert!(!is_valid_result_reference("short"));
        assert!(!is_valid_result_reference(
            "../../../etc/passwd/aaaaaaaaaaaaaaaaaaaaaaa"
        ));

        let run_uid = "11111111-1111-4111-8111-111111111111";
        let op_id = logical_operation_id(run_uid, "start").unwrap();
        let digest =
            canonical_input_digest_hex("agents", "start_run", &json!({"task": "ok"})).unwrap();
        let valid = ExecutionPayload {
            operation_id: op_id.clone(),
            client_service: "opencode".into(),
            connector_id: "agents".into(),
            operation: "start_run".into(),
            arguments: json!({"task": "ok"}),
            binding: None,
            delegation_id: None,
            result_recovery: Some(ExecutionResultRecovery {
                retain_result: true,
                reference_only: false,
                replay: Some(ReplayIdentity {
                    agent_run_uid: run_uid.into(),
                    step_id: "start".into(),
                }),
                canonical_input_digest: Some(digest),
                retention_seconds: Some(300),
                writer_fence: Some(WriterFence {
                    workspace_uid: "33333333-3333-4333-8333-333333333333".into(),
                    attempt_generation: 1,
                }),
            }),
        };
        assert!(validate_result_recovery(&valid).unwrap().is_some());

        let mut wrong_op = valid.clone();
        wrong_op.operation_id = "44444444-4444-4444-8444-444444444444".into();
        assert!(validate_result_recovery(&wrong_op).is_err());

        let mut wrong_args = valid.clone();
        wrong_args.arguments = json!({"task": "mutated"});
        assert!(validate_result_recovery(&wrong_args).is_err());

        let mut zero_gen = valid.clone();
        zero_gen
            .result_recovery
            .as_mut()
            .unwrap()
            .writer_fence
            .as_mut()
            .unwrap()
            .attempt_generation = 0;
        assert!(validate_result_recovery(&zero_gen).is_err());

        let mut bad_ref_only = valid;
        bad_ref_only
            .result_recovery
            .as_mut()
            .unwrap()
            .retain_result = false;
        bad_ref_only
            .result_recovery
            .as_mut()
            .unwrap()
            .reference_only = true;
        assert!(validate_result_recovery(&bad_ref_only).is_err());
    }
}
