use crate::{
    ExecutionLookup, ExecutionPayload, ExecutionResultLookup, authz,
    relay::{
        GetExecutionRequest, GetExecutionResultRequest, GetExecutionResultResponse,
        relay_service_client::RelayServiceClient,
    },
    request,
};
use anyhow::{Context, bail, ensure};
use rustls::crypto::aws_lc_rs::cipher_suite::TLS13_AES_128_GCM_SHA256;
use serde_json::Value;

pub const MAX_PROTECTED_RESULT_BYTES: usize = 262_144;
pub const MIN_RESULT_RETENTION_SECS: u64 = 1;
pub const MAX_RESULT_RETENTION_SECS: u64 = 86_400;
pub const DEFAULT_RESULT_RETENTION_SECS: u64 = 900;
pub const RESULT_REFERENCE_LEN: usize = 43;

const OPERATION_ID_DOMAIN: &[u8] = b"proompteng.agentrun.relay.operation.v1\0";
const CANONICAL_INPUT_DOMAIN: &[u8] = b"proompteng.relay.canonical-input.v1\0";

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplayIdentity {
    pub agent_run_uid: String,
    pub step_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriterFence {
    pub workspace_uid: String,
    pub attempt_generation: u64,
}

impl WriterFence {
    pub fn to_proto(&self) -> authz::PlatformWriterFence {
        authz::PlatformWriterFence {
            workspace_uid: self.workspace_uid.clone(),
            attempt_generation: self.attempt_generation,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionResultRecovery {
    pub retain_result: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub reference_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay: Option<ReplayIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_input_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retention_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer_fence: Option<WriterFence>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedRecovery {
    pub retain_result: bool,
    pub reference_only: bool,
    pub canonical_input_hash: [u8; 32],
    pub retention_seconds: Option<u64>,
    pub writer_fence: Option<WriterFence>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecoveredExecution {
    SucceededWithBody {
        execution: authz::PlatformExecution,
        lookup_receipt_id: String,
        result_receipt_id: String,
        result: Vec<u8>,
        content_type: String,
    },
    SucceededMissingBody {
        execution: authz::PlatformExecution,
        lookup_receipt_id: String,
        reason: String,
    },
    Started {
        execution: authz::PlatformExecution,
        lookup_receipt_id: String,
    },
    Failed {
        execution: authz::PlatformExecution,
        lookup_receipt_id: String,
    },
    Withheld {
        execution: authz::PlatformExecution,
        lookup_receipt_id: String,
    },
    Unknown {
        reason: String,
    },
}

pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    let provider = TLS13_AES_128_GCM_SHA256
        .tls13()
        .expect("static TLS 1.3 SHA-256 suite")
        .common
        .hash_provider;
    let mut ctx = provider.start();
    for part in parts {
        ctx.update(part);
    }
    let output = ctx.finish();
    output
        .as_ref()
        .try_into()
        .expect("SHA-256 produces 32 bytes")
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

pub fn hex_decode_32(value: &str) -> anyhow::Result<[u8; 32]> {
    ensure!(
        value.len() == 64
            && value
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "expected 64-character lowercase SHA-256 hex digest"
    );
    let mut out = [0u8; 32];
    for (index, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16)
            .context("invalid hex digest")?;
    }
    Ok(out)
}

pub fn is_canonical_uuid(value: &str) -> bool {
    if value.len() != 36 {
        return false;
    }
    let bytes = value.as_bytes();
    let mut all_zero = true;
    for (index, &byte) in bytes.iter().enumerate() {
        if matches!(index, 8 | 13 | 18 | 23) {
            if byte != b'-' {
                return false;
            }
        } else if byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) {
            if byte != b'0' {
                all_zero = false;
            }
        } else {
            return false;
        }
    }
    !all_zero
}

pub fn is_valid_step_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
}

/// Validates a 256-bit unpadded base64url opaque result reference (43 characters).
pub fn is_valid_result_reference(value: &str) -> bool {
    if value.len() != RESULT_REFERENCE_LEN {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
    {
        return false;
    }
    // 32 raw bytes = 256 bits = 42 * 6 + 4 bits, so the trailing base64url sextet must have its
    // two least-significant padding bits cleared.
    let last = match bytes[RESULT_REFERENCE_LEN - 1] {
        b'A'..=b'Z' => bytes[RESULT_REFERENCE_LEN - 1] - b'A',
        b'a'..=b'z' => bytes[RESULT_REFERENCE_LEN - 1] - b'a' + 26,
        b'0'..=b'9' => bytes[RESULT_REFERENCE_LEN - 1] - b'0' + 52,
        b'-' => 62,
        b'_' => 63,
        _ => return false,
    };
    (last & 0x03) == 0
}

/// Derives a deterministic RFC 9562 UUID v8 logical operation ID from `(agent_run_uid, step_id)`.
/// Retries of the same logical step in the same AgentRun always derive the exact same UUID.
pub fn logical_operation_id(agent_run_uid: &str, step_id: &str) -> anyhow::Result<String> {
    ensure!(
        is_canonical_uuid(agent_run_uid),
        "canonical non-nil AgentRun UID required"
    );
    ensure!(
        is_valid_step_id(step_id),
        "bounded logical step ID required"
    );
    let digest = sha256(&[
        OPERATION_ID_DOMAIN,
        agent_run_uid.as_bytes(),
        b"\0",
        step_id.as_bytes(),
    ]);
    let mut uuid = [0u8; 16];
    uuid.copy_from_slice(&digest[..16]);
    uuid[6] = (uuid[6] & 0x0f) | 0x80; // RFC 9562 version 8
    uuid[8] = (uuid[8] & 0x3f) | 0x80; // RFC 4122 / 9562 variant
    let hex = hex_encode(&uuid);
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

fn write_canonical_json(value: &Value, out: &mut Vec<u8>) -> anyhow::Result<()> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::to_writer(&mut *out, value).context("encode canonical JSON scalar")?;
        }
        Value::Array(items) => {
            out.push(b'[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                write_canonical_json(item, out)?;
            }
            out.push(b']');
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(left, _), (right, _)| left.cmp(right));
            out.push(b'{');
            for (index, (key, item)) in entries.into_iter().enumerate() {
                if index > 0 {
                    out.push(b',');
                }
                serde_json::to_writer(&mut *out, key).context("encode canonical JSON key")?;
                out.push(b':');
                write_canonical_json(item, out)?;
            }
            out.push(b'}');
        }
    }
    Ok(())
}

pub fn canonical_json_bytes(value: &Value) -> anyhow::Result<Vec<u8>> {
    let mut out = Vec::new();
    write_canonical_json(value, &mut out)?;
    Ok(out)
}

pub fn canonical_input_digest(
    connector_id: &str,
    operation: &str,
    arguments: &Value,
) -> anyhow::Result<[u8; 32]> {
    ensure!(
        !connector_id.is_empty() && !operation.is_empty(),
        "connector and operation required for canonical input digest"
    );
    let canonical = canonical_json_bytes(arguments)?;
    Ok(sha256(&[
        CANONICAL_INPUT_DOMAIN,
        connector_id.as_bytes(),
        b"\0",
        operation.as_bytes(),
        b"\0",
        &canonical,
    ]))
}

pub fn canonical_input_digest_hex(
    connector_id: &str,
    operation: &str,
    arguments: &Value,
) -> anyhow::Result<String> {
    Ok(hex_encode(&canonical_input_digest(
        connector_id,
        operation,
        arguments,
    )?))
}

pub fn validate_writer_fence(fence: &WriterFence) -> anyhow::Result<()> {
    ensure!(
        is_canonical_uuid(&fence.workspace_uid),
        "canonical workspace UID required for writer fence"
    );
    ensure!(
        fence.attempt_generation >= 1 && fence.attempt_generation <= i64::MAX as u64,
        "positive attempt generation required for writer fence"
    );
    Ok(())
}

pub fn validate_result_recovery(
    payload: &ExecutionPayload,
) -> anyhow::Result<Option<ValidatedRecovery>> {
    let Some(recovery) = &payload.result_recovery else {
        return Ok(None);
    };
    if let Some(replay) = &recovery.replay {
        let derived = logical_operation_id(&replay.agent_run_uid, &replay.step_id)?;
        ensure!(
            payload.operation_id == derived,
            "execution operationId differs from its AgentRun replay identity"
        );
    }
    let canonical_input_hash = canonical_input_digest(
        &payload.connector_id,
        &payload.operation,
        &payload.arguments,
    )?;
    if let Some(expected_hex) = &recovery.canonical_input_digest {
        let expected = hex_decode_32(expected_hex)?;
        ensure!(
            expected == canonical_input_hash,
            "execution canonicalInputDigest differs from its input arguments"
        );
    }
    if recovery.reference_only && !recovery.retain_result {
        bail!("referenceOnly requires retainResult");
    }
    if let Some(seconds) = recovery.retention_seconds {
        ensure!(
            recovery.retain_result,
            "retentionSeconds requires retainResult"
        );
        ensure!(
            (MIN_RESULT_RETENTION_SECS..=MAX_RESULT_RETENTION_SECS).contains(&seconds),
            "retentionSeconds exceeds its allowed bounds"
        );
    }
    if let Some(fence) = &recovery.writer_fence {
        validate_writer_fence(fence)?;
    }
    Ok(Some(ValidatedRecovery {
        retain_result: recovery.retain_result,
        reference_only: recovery.reference_only,
        canonical_input_hash,
        retention_seconds: recovery.retention_seconds,
        writer_fence: recovery.writer_fence.clone(),
    }))
}

pub fn verify_result_response(
    expected_operation_id: &str,
    expected_reference: &str,
    expected_result_hash: &[u8],
    response: &GetExecutionResultResponse,
) -> anyhow::Result<()> {
    ensure!(
        response.operation_id == expected_operation_id,
        "result response operation ID mismatch"
    );
    ensure!(
        response.result_reference == expected_reference
            && is_valid_result_reference(&response.result_reference),
        "result response reference mismatch"
    );
    ensure!(
        response.result.len() <= MAX_PROTECTED_RESULT_BYTES,
        "result response exceeds its byte budget"
    );
    ensure!(
        response.result_hash.len() == 32 && response.result_hash == expected_result_hash,
        "result response digest mismatch"
    );
    ensure!(
        sha256(&[&response.result]).as_slice() == response.result_hash.as_slice(),
        "result body failed SHA-256 integrity verification"
    );
    ensure!(
        is_canonical_uuid(&response.authorization_receipt_id)
            && is_canonical_uuid(&response.execution_receipt_id)
            && is_canonical_uuid(&response.lookup_receipt_id),
        "invalid receipt UUID in result response"
    );
    ensure!(
        response.expires_at_unix_ms > 0,
        "missing result retention deadline"
    );
    Ok(())
}

/// Observes (and optionally reconciles) an execution via Relay without re-dispatching `Execute`.
/// When `fetch_body` is true and the execution succeeded with an available protected result
/// reference, fetches and SHA-256-verifies the protected result body. A receipt alone can never
/// restore a missing or expired body.
#[allow(clippy::too_many_arguments)]
pub async fn recover_execution(
    client: &mut RelayServiceClient<tonic::transport::Channel>,
    subject: authz::PlatformSubject,
    execution_body: String,
    binding: Option<authz::PlatformBinding>,
    delegation_id: Option<String>,
    writer_fence: Option<WriterFence>,
    reconcile: bool,
    fetch_body: bool,
) -> RecoveredExecution {
    recover_execution_with_subject(
        client,
        move |_| Ok(subject.clone()),
        execution_body,
        binding,
        delegation_id,
        writer_fence,
        reconcile,
        fetch_body,
    )
    .await
}

/// Like [`recover_execution`], but constructs a fresh [`authz::PlatformSubject`] for each RPC body
/// (for example, to sign a distinct single-use DPoP proof for `GetExecution` and
/// `GetExecutionResult`).
#[allow(clippy::too_many_arguments)]
pub async fn recover_execution_with_subject<F>(
    client: &mut RelayServiceClient<tonic::transport::Channel>,
    mut make_subject: F,
    execution_body: String,
    binding: Option<authz::PlatformBinding>,
    delegation_id: Option<String>,
    writer_fence: Option<WriterFence>,
    reconcile: bool,
    fetch_body: bool,
) -> RecoveredExecution
where
    F: FnMut(&[u8]) -> anyhow::Result<authz::PlatformSubject>,
{
    let payload: ExecutionPayload = match serde_json::from_str(&execution_body) {
        Ok(payload) => payload,
        Err(_) => {
            return RecoveredExecution::Unknown {
                reason: "invalid original execution body".into(),
            };
        }
    };
    let execution_hash = sha256(&[execution_body.as_bytes()]);
    let lookup_body = match serde_json::to_vec(&ExecutionLookup {
        execution_body: execution_body.clone(),
        binding: binding.clone(),
        delegation_id: delegation_id.clone(),
        reconcile: reconcile.then_some(true),
        writer_fence: writer_fence.clone(),
    }) {
        Ok(bytes) => bytes,
        Err(_) => {
            return RecoveredExecution::Unknown {
                reason: "failed to encode execution lookup".into(),
            };
        }
    };
    let lookup_subject = match make_subject(&lookup_body) {
        Ok(subject) => subject,
        Err(error) => {
            return RecoveredExecution::Unknown {
                reason: format!("failed to build lookup subject: {error}"),
            };
        }
    };
    let response = match client
        .get_execution(request(GetExecutionRequest {
            subject: Some(lookup_subject),
            body: lookup_body,
        }))
        .await
    {
        Ok(response) => response.into_inner(),
        Err(status) => {
            return RecoveredExecution::Unknown {
                reason: format!("execution lookup unavailable ({:?})", status.code()),
            };
        }
    };
    let Some(execution) = response.execution else {
        return RecoveredExecution::Unknown {
            reason: "execution snapshot missing".into(),
        };
    };
    if execution.operation_id != payload.operation_id
        || execution.request_hash != execution_hash
        || !is_canonical_uuid(&execution.authorization_receipt_id)
        || !is_canonical_uuid(&execution.execution_receipt_id)
        || !is_canonical_uuid(&response.lookup_receipt_id)
        || execution.upstream_status > 599
        || execution.updated_at_unix_ms == 0
    {
        return RecoveredExecution::Unknown {
            reason: "invalid execution snapshot".into(),
        };
    }
    match execution.outcome.as_str() {
        "started" => RecoveredExecution::Started {
            execution,
            lookup_receipt_id: response.lookup_receipt_id,
        },
        "failed" => RecoveredExecution::Failed {
            execution,
            lookup_receipt_id: response.lookup_receipt_id,
        },
        "withheld" => RecoveredExecution::Withheld {
            execution,
            lookup_receipt_id: response.lookup_receipt_id,
        },
        "succeeded" => {
            if execution.result_hash.len() != 32 {
                return RecoveredExecution::Unknown {
                    reason: "missing result digest on succeeded execution".into(),
                };
            }
            if !fetch_body {
                return RecoveredExecution::SucceededMissingBody {
                    execution,
                    lookup_receipt_id: response.lookup_receipt_id,
                    reason: "caller requested status receipt only".into(),
                };
            }
            if !execution.result_available
                || !is_valid_result_reference(&execution.result_reference)
            {
                return RecoveredExecution::SucceededMissingBody {
                    execution,
                    lookup_receipt_id: response.lookup_receipt_id,
                    reason: "protected result body unavailable; receipt alone cannot restore it"
                        .into(),
                };
            }
            let result_lookup_body = match serde_json::to_vec(&ExecutionResultLookup {
                execution_body,
                result_reference: execution.result_reference.clone(),
                binding,
                delegation_id,
                writer_fence,
            }) {
                Ok(bytes) => bytes,
                Err(_) => {
                    return RecoveredExecution::SucceededMissingBody {
                        execution,
                        lookup_receipt_id: response.lookup_receipt_id,
                        reason: "failed to encode result reference lookup".into(),
                    };
                }
            };
            let result_subject = match make_subject(&result_lookup_body) {
                Ok(subject) => subject,
                Err(error) => {
                    return RecoveredExecution::Unknown {
                        reason: format!("failed to build result lookup subject: {error}"),
                    };
                }
            };
            let fetched = match client
                .get_execution_result(request(GetExecutionResultRequest {
                    subject: Some(result_subject),
                    body: result_lookup_body,
                }))
                .await
            {
                Ok(fetched) => fetched.into_inner(),
                Err(status)
                    if matches!(
                        status.code(),
                        tonic::Code::PermissionDenied | tonic::Code::Unauthenticated
                    ) =>
                {
                    return RecoveredExecution::Unknown {
                        reason: format!("protected result access denied ({:?})", status.code()),
                    };
                }
                Err(status) => {
                    return RecoveredExecution::SucceededMissingBody {
                        execution,
                        lookup_receipt_id: response.lookup_receipt_id,
                        reason: format!("protected result read failed ({:?})", status.code()),
                    };
                }
            };
            if let Err(error) = verify_result_response(
                &payload.operation_id,
                &execution.result_reference,
                &execution.result_hash,
                &fetched,
            ) {
                return RecoveredExecution::SucceededMissingBody {
                    execution,
                    lookup_receipt_id: response.lookup_receipt_id,
                    reason: error.to_string(),
                };
            }
            RecoveredExecution::SucceededWithBody {
                execution,
                lookup_receipt_id: response.lookup_receipt_id,
                result_receipt_id: fetched.lookup_receipt_id,
                result: fetched.result,
                content_type: fetched.content_type,
            }
        }
        _ => RecoveredExecution::Unknown {
            reason: "unrecognized execution outcome".into(),
        },
    }
}
