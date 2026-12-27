use super::{
    authorization,
    result_store::{
        MAX_PROTECTED_RESULT_BYTES, MAX_RESULT_RETENTION_SECS, MAX_TOTAL_RESULT_BYTES,
        MAX_TOTAL_RESULTS, MAX_WORKSPACE_RESULT_BYTES, MAX_WORKSPACE_RESULTS,
        MIN_RESULT_RETENTION_SECS, ResultBinding, ResultStore,
    },
};
use crate::{
    decision,
    native::Native,
    proto::{self, actor::Identity},
    registry,
    store::{self, Database, sql_error},
};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tonic::Status;
use uuid::Uuid;

fn parse_optional_hash(bytes: &[u8]) -> Result<Option<Vec<u8>>, Status> {
    if bytes.is_empty() {
        Ok(None)
    } else if bytes.len() == 32 {
        Ok(Some(bytes.to_vec()))
    } else {
        Err(Status::invalid_argument(
            "canonical input digest must contain 32 bytes",
        ))
    }
}

fn parse_writer_fence(
    fence: Option<&proto::PlatformWriterFence>,
) -> Result<Option<(Uuid, i64)>, Status> {
    let Some(fence) = fence else {
        return Ok(None);
    };
    let workspace_uid = decision::parse_uuid(&fence.workspace_uid)?;
    let generation = i64::try_from(fence.attempt_generation)
        .ok()
        .filter(|&value| value >= 1)
        .ok_or_else(|| Status::invalid_argument("positive writer attempt generation required"))?;
    Ok(Some((workspace_uid, generation)))
}

fn valid_content_type(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Owner {
    Human(String),
    Workload(String),
}

impl Owner {
    fn kind(&self) -> &'static str {
        match self {
            Self::Human(_) => "human",
            Self::Workload(_) => "workload",
        }
    }

    fn id(&self) -> &str {
        match self {
            Self::Human(id) | Self::Workload(id) => id,
        }
    }
}

pub(crate) async fn owner(
    connection: &tokio_postgres::Client,
    receipt: &proto::AuditReceipt,
) -> Result<Owner, Status> {
    owner_with_client(connection, receipt).await
}

async fn owner_with_client<C: GenericClient + Sync>(
    connection: &C,
    receipt: &proto::AuditReceipt,
) -> Result<Owner, Status> {
    match receipt
        .actor
        .as_ref()
        .and_then(|actor| actor.identity.as_ref())
    {
        Some(Identity::HumanId(id)) => Ok(Owner::Human(id.clone())),
        Some(Identity::WorkloadId(id)) => Ok(Owner::Workload(id.clone())),
        Some(Identity::AgentId(id)) => {
            let row = connection
                .query_opt(
                    "SELECT issuer_id FROM ofz.platform_delegations WHERE id=$1 AND agent_id=$2 AND client_service=$3",
                    &[
                        &decision::parse_uuid(&receipt.grant_id)?,
                        &decision::parse_uuid(id)?,
                        &receipt.platform_client,
                    ],
                )
                .await
                .map_err(sql_error)?
                .ok_or_else(|| Status::not_found("execution unavailable"))?;
            Ok(Owner::Human(row.get(0)))
        }
        _ => Err(Status::not_found("execution unavailable")),
    }
}

async fn advance_writer_fence<C: GenericClient + Sync>(
    client: &C,
    workspace_id: Uuid,
    writer_workspace_uid: Uuid,
    client_service: &str,
    owner: &Owner,
    generation: i64,
) -> Result<(), Status> {
    client
        .execute(
            "INSERT INTO ofz.platform_writer_fences(workspace_id,writer_workspace_uid,client_service,owner_kind,owner_id,highest_generation) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
            &[
                &workspace_id,
                &writer_workspace_uid,
                &client_service,
                &owner.kind(),
                &owner.id(),
                &generation,
            ],
        )
        .await
        .map_err(sql_error)?;
    let row = client
        .query_one(
            "SELECT highest_generation FROM ofz.platform_writer_fences WHERE workspace_id=$1 AND writer_workspace_uid=$2 AND client_service=$3 AND owner_kind=$4 AND owner_id=$5 FOR UPDATE",
            &[
                &workspace_id,
                &writer_workspace_uid,
                &client_service,
                &owner.kind(),
                &owner.id(),
            ],
        )
        .await
        .map_err(sql_error)?;
    let highest: i64 = row.get(0);
    if generation < highest {
        return Err(Status::failed_precondition(
            "stale writer attempt generation",
        ));
    }
    if generation > highest {
        client
            .execute(
                "UPDATE ofz.platform_writer_fences SET highest_generation=$6,updated_at_ms=ofz.now_ms() WHERE workspace_id=$1 AND writer_workspace_uid=$2 AND client_service=$3 AND owner_kind=$4 AND owner_id=$5",
                &[
                    &workspace_id,
                    &writer_workspace_uid,
                    &client_service,
                    &owner.kind(),
                    &owner.id(),
                    &generation,
                ],
            )
            .await
            .map_err(sql_error)?;
    }
    Ok(())
}

async fn verify_writer_fence<C: GenericClient + Sync>(
    client: &C,
    workspace_id: Uuid,
    stored_workspace_uid: Option<Uuid>,
    stored_generation: Option<i64>,
    client_service: &str,
    owner: &Owner,
    supplied: Option<(Uuid, i64)>,
) -> Result<(), Status> {
    match (stored_workspace_uid, stored_generation, supplied) {
        (None, None, None) => Ok(()),
        (Some(stored_ws), Some(stored_gen), Some((supplied_ws, supplied_gen))) => {
            if supplied_ws != stored_ws {
                return Err(Status::not_found("execution unavailable"));
            }
            let current_highest = client
                .query_opt(
                    "SELECT highest_generation FROM ofz.platform_writer_fences WHERE workspace_id=$1 AND writer_workspace_uid=$2 AND client_service=$3 AND owner_kind=$4 AND owner_id=$5",
                    &[
                        &workspace_id,
                        &stored_ws,
                        &client_service,
                        &owner.kind(),
                        &owner.id(),
                    ],
                )
                .await
                .map_err(sql_error)?
                .map(|row| row.get::<_, i64>(0))
                .unwrap_or(0);
            let floor = current_highest.max(stored_gen);
            if supplied_gen < floor {
                return Err(Status::failed_precondition(
                    "stale writer attempt generation",
                ));
            }
            Ok(())
        }
        _ => Err(Status::not_found("execution unavailable")),
    }
}

pub async fn record(
    database: &Database,
    results: &ResultStore,
    peer: &str,
    request: proto::RecordPlatformExecutionRequest,
) -> Result<proto::RecordPlatformExecutionResponse, Status> {
    Box::pin(record_inner(database, results, peer, request)).await
}

async fn record_inner(
    database: &Database,
    results: &ResultStore,
    peer: &str,
    request: proto::RecordPlatformExecutionRequest,
) -> Result<proto::RecordPlatformExecutionResponse, Status> {
    if !registry::configured()?.has_role(peer, "relay.executor") {
        return Err(Status::permission_denied("connector executor required"));
    }
    let operation = decision::parse_uuid(&request.operation_id)?;
    let authorization = decision::parse_uuid(&request.authorization_receipt_id)?;
    let reconciliation_auth = if request.reconciliation_authorization_receipt_id.is_empty() {
        None
    } else {
        Some(decision::parse_uuid(
            &request.reconciliation_authorization_receipt_id,
        )?)
    };
    let canonical_input_hash = parse_optional_hash(&request.canonical_input_hash)?;
    let writer_fence = parse_writer_fence(request.writer_fence.as_ref())?;
    let wants_retention = request.result_retention_seconds > 0;
    if request.request_hash.len() != 32
        || !matches!(
            request.outcome.as_str(),
            "started" | "succeeded" | "failed" | "withheld"
        )
        || (request.outcome == "started"
            && (request.upstream_status != 0
                || !request.result_hash.is_empty()
                || !request.result_body.is_empty()
                || !request.result_content_type.is_empty()
                || reconciliation_auth.is_some()))
        || (request.outcome == "succeeded" && request.result_hash.len() != 32)
        || (!request.result_hash.is_empty() && request.result_hash.len() != 32)
        || request.upstream_status > 599
    {
        return Err(Status::invalid_argument(
            "invalid platform execution outcome",
        ));
    }
    if matches!(request.outcome.as_str(), "failed" | "withheld")
        && (wants_retention
            || !request.result_body.is_empty()
            || !request.result_content_type.is_empty())
    {
        return Err(Status::invalid_argument(
            "non-succeeded execution cannot retain a protected result body",
        ));
    }
    if request.outcome == "started" && wants_retention {
        if !(MIN_RESULT_RETENTION_SECS..=MAX_RESULT_RETENTION_SECS)
            .contains(&request.result_retention_seconds)
        {
            return Err(Status::invalid_argument(
                "invalid protected result retention window",
            ));
        }
        if !results.is_enabled() {
            return Err(Status::failed_precondition(
                "protected execution result storage is not configured",
            ));
        }
    }
    if request.outcome == "succeeded" {
        if wants_retention {
            if !(MIN_RESULT_RETENTION_SECS..=MAX_RESULT_RETENTION_SECS)
                .contains(&request.result_retention_seconds)
                || request.result_body.len() > MAX_PROTECTED_RESULT_BYTES
                || !valid_content_type(&request.result_content_type)
                || Sha256::digest(&request.result_body).as_slice() != request.result_hash.as_slice()
            {
                return Err(Status::invalid_argument(
                    "invalid protected execution result payload",
                ));
            }
            if !results.is_enabled() {
                return Err(Status::failed_precondition(
                    "protected execution result storage is not configured",
                ));
            }
        } else if !request.result_body.is_empty() || !request.result_content_type.is_empty() {
            return Err(Status::invalid_argument(
                "protected result body requires explicit retention",
            ));
        }
    }

    let mut client = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("execution audit database unavailable"))?;
    let tx = client.transaction().await.map_err(sql_error)?;
    let auth_query = if reconciliation_auth.is_some() {
        "SELECT receipt FROM ofz.audit WHERE id=$1"
    } else {
        "SELECT receipt FROM ofz.audit WHERE id=$1 AND created_at_ms>ofz.now_ms()-60000"
    };
    let row = tx
        .query_opt(auth_query, &[&authorization])
        .await
        .map_err(sql_error)?
        .ok_or_else(|| Status::permission_denied("recent execution authorization required"))?;
    let original_receipt: proto::AuditReceipt = store::decode(row.get(0))?;
    let state = store::state(&*tx).await?;
    if !original_receipt.allowed
        || original_receipt.workload_id != peer
        || original_receipt.operation_id != operation.to_string()
        || original_receipt.platform_request_hash != request.request_hash
        || original_receipt.platform_action.is_empty()
        || original_receipt.recovery_generation != state.recovery_generation
    {
        return Err(Status::permission_denied(
            "execution outcome differs from its authorization",
        ));
    }
    let original_owner = owner_with_client(&*tx, &original_receipt).await?;

    let previous = tx
        .query_opt(
            "SELECT e.authorization_receipt_id,e.outcome,e.upstream_status,e.result_hash,e.audit_receipt_id,e.workspace_id,e.provider_connection_id,e.provider_credential_revision,e.canonical_input_hash,e.writer_workspace_uid,e.attempt_generation,e.result_ref,e.result_expires_at_ms,a.receipt FROM ofz.platform_executions e JOIN ofz.audit a ON a.id=e.authorization_receipt_id WHERE e.operation_id=$1 FOR UPDATE OF e",
            &[&operation],
        )
        .await
        .map_err(sql_error)?;

    let mut receipt = original_receipt.clone();
    let workspace_uuid = if let Some(row) = &previous {
        let workspace: Uuid = row.get(5);
        if !receipt.platform_workspace_id.is_empty()
            && receipt.platform_workspace_id != workspace.to_string()
        {
            return Err(Status::permission_denied(
                "execution workspace differs from its authorization",
            ));
        }
        receipt.platform_workspace_id = workspace.to_string();
        workspace
    } else {
        decision::parse_uuid(&receipt.platform_workspace_id)?
    };

    if let Some(reconcile_id) = reconciliation_auth {
        if reconcile_id == authorization || previous.is_none() {
            return Err(Status::permission_denied(
                "fresh reconciliation authorization for an existing execution is required",
            ));
        }
        let reconcile_row = tx
            .query_opt(
                "SELECT receipt FROM ofz.audit WHERE id=$1 AND created_at_ms>ofz.now_ms()-60000",
                &[&reconcile_id],
            )
            .await
            .map_err(sql_error)?
            .ok_or_else(|| {
                Status::permission_denied("recent reconciliation authorization required")
            })?;
        let reconcile_receipt: proto::AuditReceipt = store::decode(reconcile_row.get(0))?;
        if !reconcile_receipt.allowed
            || reconcile_receipt.workload_id != peer
            || reconcile_receipt.operation_id != operation.to_string()
            || reconcile_receipt.platform_client != original_receipt.platform_client
            || reconcile_receipt.platform_action != original_receipt.platform_action
            || reconcile_receipt.platform_resources != original_receipt.platform_resources
            || reconcile_receipt.platform_workspace_id != workspace_uuid.to_string()
            || reconcile_receipt.platform_request_hash == request.request_hash
            || reconcile_receipt.recovery_generation != state.recovery_generation
            || owner_with_client(&*tx, &reconcile_receipt).await? != original_owner
        {
            return Err(Status::permission_denied(
                "reconciliation authorization differs from execution identity",
            ));
        }
        receipt.actor = reconcile_receipt.actor;
        receipt.session_id = reconcile_receipt.session_id;
        receipt.grant_id = reconcile_receipt.grant_id;
        receipt.workspace_uid = reconcile_receipt.workspace_uid;
        receipt.runtime_epoch = reconcile_receipt.runtime_epoch;
        receipt.origin = reconcile_receipt.origin;
        receipt.revision = reconcile_receipt.revision;
    }

    if let Some(row) = &previous {
        let existing_auth: Uuid = row.get(0);
        let existing_outcome: String = row.get(1);
        let existing_status: i32 = row.get(2);
        let existing_result_hash: Vec<u8> = row.get(3);
        let existing_audit: Uuid = row.get(4);
        let stored_canonical: Option<Vec<u8>> = row.get(8);
        let stored_writer_ws: Option<Uuid> = row.get(9);
        let stored_attempt_gen: Option<i64> = row.get(10);
        let existing_result_ref: Option<String> = row.get(11);
        let existing_result_expires: Option<i64> = row.get(12);
        let prior_auth_receipt: proto::AuditReceipt = store::decode(row.get(13))?;

        if request.outcome == "started" {
            let conflicting = prior_auth_receipt.platform_request_hash != request.request_hash
                || stored_canonical != canonical_input_hash
                || stored_writer_ws != writer_fence.map(|(ws, _)| ws);
            return Err(Status::already_exists(if conflicting {
                "execution ID conflicts with a different request"
            } else {
                "execution ID already used"
            }));
        }
        if existing_auth != authorization {
            return Err(Status::already_exists("execution ID already used"));
        }
        if stored_canonical.is_some()
            && canonical_input_hash.is_some()
            && stored_canonical != canonical_input_hash
        {
            return Err(Status::permission_denied(
                "execution input digest differs from its durable start",
            ));
        }

        // Enforce live-writer fencing on non-withheld terminal transitions; withheld always wins
        // fail-closed so revoked results are never left retained.
        if request.outcome != "withheld" {
            match (stored_writer_ws, stored_attempt_gen, writer_fence) {
                (None, None, None) => {}
                (Some(stored_ws), Some(stored_gen), Some((supplied_ws, supplied_gen))) => {
                    if supplied_ws != stored_ws {
                        return Err(Status::permission_denied(
                            "execution writer workspace differs from its durable start",
                        ));
                    }
                    if reconciliation_auth.is_some() {
                        if supplied_gen < stored_gen {
                            return Err(Status::failed_precondition(
                                "stale writer attempt generation",
                            ));
                        }
                        advance_writer_fence(
                            &*tx,
                            workspace_uuid,
                            stored_ws,
                            &original_receipt.platform_client,
                            &original_owner,
                            supplied_gen,
                        )
                        .await?;
                    } else {
                        if supplied_gen != stored_gen {
                            return Err(Status::failed_precondition(
                                "stale writer attempt generation",
                            ));
                        }
                        verify_writer_fence(
                            &*tx,
                            workspace_uuid,
                            Some(stored_ws),
                            Some(stored_gen),
                            &original_receipt.platform_client,
                            &original_owner,
                            Some((supplied_ws, supplied_gen)),
                        )
                        .await?;
                    }
                }
                _ => {
                    return Err(Status::permission_denied(
                        "execution writer fence differs from its durable start",
                    ));
                }
            }
        }

        if existing_outcome == request.outcome
            && existing_status == request.upstream_status as i32
            && existing_result_hash == request.result_hash
        {
            if request.outcome == "succeeded" && wants_retention && existing_result_ref.is_none() {
                return Err(Status::already_exists(
                    "execution already completed without protected result",
                ));
            }
            let (returned_ref, returned_exp) = if request.outcome == "succeeded"
                && let (Some(reference), Some(expires_ms)) =
                    (existing_result_ref, existing_result_expires)
                && expires_ms as u64 > state.now_ms
            {
                let exists: bool = tx
                    .query_one(
                        "SELECT EXISTS(SELECT 1 FROM ofz.platform_execution_results WHERE operation_id=$1 AND expires_at_ms>ofz.now_ms())",
                        &[&operation],
                    )
                    .await
                    .map_err(sql_error)?
                    .get(0);
                if exists {
                    (reference, expires_ms as u64)
                } else {
                    (String::new(), 0)
                }
            } else {
                (String::new(), 0)
            };
            return Ok(proto::RecordPlatformExecutionResponse {
                audit_receipt_id: existing_audit.to_string(),
                result_reference: returned_ref,
                result_expires_at_unix_ms: returned_exp,
            });
        }
        let withheld_after_success = existing_outcome == "succeeded"
            && request.outcome == "withheld"
            && existing_status == request.upstream_status as i32
            && existing_result_hash == request.result_hash;
        if !withheld_after_success && existing_outcome != "started" {
            return Err(Status::already_exists("execution already completed"));
        }
    } else if request.outcome != "started" {
        return Err(Status::failed_precondition(
            "execution has no durable start",
        ));
    } else if let Some((writer_ws, generation)) = writer_fence {
        advance_writer_fence(
            &*tx,
            workspace_uuid,
            writer_ws,
            &original_receipt.platform_client,
            &original_owner,
            generation,
        )
        .await?;
    }

    let mut stored_ref: Option<String> = None;
    let mut stored_ref_hash: Option<Vec<u8>> = None;
    let mut stored_content_type: Option<String> = None;
    let mut stored_byte_length: Option<i32> = None;
    let mut stored_expires_ms: Option<i64> = None;

    if request.outcome == "succeeded" && wants_retention {
        tx.execute(
            "DELETE FROM ofz.platform_execution_results WHERE operation_id IN (SELECT operation_id FROM ofz.platform_execution_results WHERE expires_at_ms<=ofz.now_ms() LIMIT 128)",
            &[],
        )
        .await
        .map_err(sql_error)?;
        let ws_usage = tx
            .query_one(
                "SELECT count(*)::bigint, COALESCE(sum(byte_length), 0)::bigint FROM ofz.platform_execution_results WHERE workspace_id=$1 AND expires_at_ms>ofz.now_ms()",
                &[&workspace_uuid],
            )
            .await
            .map_err(sql_error)?;
        let ws_count: i64 = ws_usage.get(0);
        let ws_bytes: i64 = ws_usage.get(1);
        let total_usage = tx
            .query_one(
                "SELECT count(*)::bigint, COALESCE(sum(byte_length), 0)::bigint FROM ofz.platform_execution_results WHERE expires_at_ms>ofz.now_ms()",
                &[],
            )
            .await
            .map_err(sql_error)?;
        let total_count: i64 = total_usage.get(0);
        let total_bytes: i64 = total_usage.get(1);
        let new_bytes = request.result_body.len() as i64;
        if ws_count >= MAX_WORKSPACE_RESULTS
            || ws_bytes.saturating_add(new_bytes) > MAX_WORKSPACE_RESULT_BYTES
            || total_count >= MAX_TOTAL_RESULTS
            || total_bytes.saturating_add(new_bytes) > MAX_TOTAL_RESULT_BYTES
        {
            return Err(Status::resource_exhausted(
                "protected execution result storage budget exceeded",
            ));
        }

        let (reference, ref_hash) = ResultStore::generate_reference();
        let expires_at_ms = i64::try_from(
            state
                .now_ms
                .checked_add(request.result_retention_seconds.saturating_mul(1000))
                .ok_or_else(|| Status::invalid_argument("retention expiry overflow"))?,
        )
        .map_err(|_| Status::invalid_argument("retention expiry overflow"))?;
        let binding = ResultBinding {
            operation_id: operation,
            workspace_id: workspace_uuid,
            owner_kind: original_owner.kind(),
            owner_id: original_owner.id(),
            client_service: &original_receipt.platform_client,
            request_hash: &request.request_hash,
            result_hash: &request.result_hash,
            result_ref_hash: &ref_hash,
            content_type: &request.result_content_type,
            byte_length: request.result_body.len(),
            expires_at_ms,
        };
        let sealed = results.seal(&binding, &request.result_body)?;
        let byte_len = request.result_body.len() as i32;
        tx.execute(
            "INSERT INTO ofz.platform_execution_results(operation_id,workspace_id,owner_kind,owner_id,client_service,request_hash,result_hash,result_ref,result_ref_hash,content_type,byte_length,sealed,created_at_ms,expires_at_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
            &[
                &operation,
                &workspace_uuid,
                &original_owner.kind(),
                &original_owner.id(),
                &original_receipt.platform_client,
                &request.request_hash,
                &request.result_hash,
                &reference,
                &ref_hash,
                &request.result_content_type,
                &byte_len,
                &sealed,
                &(state.now_ms as i64),
                &expires_at_ms,
            ],
        )
        .await
        .map_err(sql_error)?;
        stored_ref = Some(reference);
        stored_ref_hash = Some(ref_hash);
        stored_content_type = Some(request.result_content_type.clone());
        stored_byte_length = Some(byte_len);
        stored_expires_ms = Some(expires_at_ms);
    } else if request.outcome == "withheld" {
        tx.execute(
            "DELETE FROM ofz.platform_execution_results WHERE operation_id=$1",
            &[&operation],
        )
        .await
        .map_err(sql_error)?;
    }

    receipt.id = Uuid::new_v4().to_string();
    receipt.created_at_unix_ms = state.now_ms;
    receipt.reason = if reconciliation_auth.is_some() {
        format!(
            "connector execution reconciled {} (upstream status {})",
            request.outcome, request.upstream_status
        )
    } else {
        format!(
            "connector execution {} (upstream status {})",
            request.outcome, request.upstream_status
        )
    };
    receipt.platform_action = format!("relay.execution.{}", request.outcome);
    receipt.allowed = request.outcome == "started" || request.outcome == "succeeded";
    // Audit records contain only digests and receipt references, never data bodies or raw tokens.
    let target = if let Some(ref_hash) = &stored_ref_hash {
        serde_json::to_string(&(
            &request.authorization_receipt_id,
            &request.result_hash,
            ref_hash,
        ))
    } else {
        serde_json::to_string(&(&request.authorization_receipt_id, &request.result_hash))
    }
    .map_err(|_| Status::internal("encode execution audit target"))?;
    store::record_audit(&*tx, &receipt, &target).await?;

    let audit_uuid = decision::parse_uuid(&receipt.id)?;
    let changed = if request.outcome == "started" {
        let writer_ws = writer_fence.map(|(ws, _)| ws);
        let attempt_gen = writer_fence.map(|(_, generation)| generation);
        tx.execute(
            "INSERT INTO ofz.platform_executions(operation_id,authorization_receipt_id,outcome,upstream_status,result_hash,audit_receipt_id,workspace_id,canonical_input_hash,writer_workspace_uid,attempt_generation) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(operation_id) DO NOTHING",
            &[
                &operation,
                &authorization,
                &request.outcome,
                &(request.upstream_status as i32),
                &request.result_hash,
                &audit_uuid,
                &workspace_uuid,
                &canonical_input_hash,
                &writer_ws,
                &attempt_gen,
            ],
        )
        .await
        .map_err(sql_error)?
    } else {
        tx.execute(
            "UPDATE ofz.platform_executions SET outcome=$3,upstream_status=$4,result_hash=$5,audit_receipt_id=$6,result_ref=$8,result_content_type=$9,result_byte_length=$10,result_expires_at_ms=$11 WHERE operation_id=$1 AND authorization_receipt_id=$2 AND workspace_id=$7",
            &[
                &operation,
                &authorization,
                &request.outcome,
                &(request.upstream_status as i32),
                &request.result_hash,
                &audit_uuid,
                &workspace_uuid,
                &stored_ref,
                &stored_content_type,
                &stored_byte_length,
                &stored_expires_ms,
            ],
        )
        .await
        .map_err(sql_error)?
    };
    if changed != 1 {
        return Err(Status::already_exists("execution ID already used"));
    }
    if request.outcome == "failed"
        && request.upstream_status == 401
        && let Some(row) = &previous
        && let (Some(provider), Some(revision)) =
            (row.get::<_, Option<Uuid>>(6), row.get::<_, Option<i64>>(7))
    {
        tx.execute(
            "UPDATE ofz.provider_connections SET state='reconnect',revision=revision+1,credential=NULL,expires_at_ms=NULL,updated_at_ms=ofz.now_ms() WHERE id=$1 AND revision=$2 AND state='ready'",
            &[&provider, &revision],
        )
        .await
        .map_err(sql_error)?;
    }
    tx.commit().await.map_err(sql_error)?;
    Ok(proto::RecordPlatformExecutionResponse {
        audit_receipt_id: receipt.id,
        result_reference: stored_ref.unwrap_or_default(),
        result_expires_at_unix_ms: stored_expires_ms.map(|v| v as u64).unwrap_or(0),
    })
}

pub async fn get(
    database: &Database,
    native: &Native,
    peer: &str,
    request: proto::GetPlatformExecutionRequest,
) -> Result<proto::GetPlatformExecutionResponse, Status> {
    Box::pin(get_inner(database, native, peer, request)).await
}

async fn get_inner(
    database: &Database,
    native: &Native,
    peer: &str,
    request: proto::GetPlatformExecutionRequest,
) -> Result<proto::GetPlatformExecutionResponse, Status> {
    if !registry::configured()?.has_role(peer, "relay.executor") {
        return Err(Status::permission_denied("connector executor required"));
    }
    let mut authorization = request
        .authorization
        .ok_or_else(|| Status::invalid_argument("execution lookup authorization required"))?;
    let canonical_input_hash = parse_optional_hash(&request.canonical_input_hash)?;
    let writer_fence = parse_writer_fence(request.writer_fence.as_ref())?;
    if request.execution_request_hash.len() != 32
        || authorization.request_hash == request.execution_request_hash
        || !authorization.audit_receipt_id.is_empty()
    {
        return Err(Status::invalid_argument(
            "fresh execution lookup authorization required",
        ));
    }
    let decision = authorization::check(database, native, peer, authorization.clone()).await?;
    if !decision.allowed {
        return Err(Status::permission_denied("execution lookup denied"));
    }
    authorization.audit_receipt_id = decision.audit_receipt_id.clone();
    let execution = {
        let connection = database
            .pool
            .get()
            .await
            .map_err(|_| Status::unavailable("execution database unavailable"))?;
        let current = connection
            .query_one(
                "SELECT receipt FROM ofz.audit WHERE id=$1",
                &[&decision::parse_uuid(&decision.audit_receipt_id)?],
            )
            .await
            .map_err(sql_error)?;
        let current: proto::AuditReceipt = store::decode(current.get(0))?;
        let operation_uuid = decision::parse_uuid(&authorization.operation_id)?;
        let row = connection
            .query_opt(
                "SELECT e.authorization_receipt_id,e.outcome,e.upstream_status,e.result_hash,e.audit_receipt_id,a.receipt,o.created_at_ms,e.workspace_id,e.canonical_input_hash,e.writer_workspace_uid,e.attempt_generation,ofz.now_ms() FROM ofz.platform_executions e JOIN ofz.audit a ON a.id=e.authorization_receipt_id JOIN ofz.audit o ON o.id=e.audit_receipt_id WHERE e.operation_id=$1",
                &[&operation_uuid],
            )
            .await
            .map_err(sql_error)?
            .ok_or_else(|| Status::not_found("execution unavailable"))?;
        let original: proto::AuditReceipt = store::decode(row.get(5))?;
        let workspace_uuid: Uuid = row.get(7);
        let current_owner = owner(&connection, &current).await?;
        let original_owner = owner(&connection, &original).await?;
        let stored_canonical: Option<Vec<u8>> = row.get(8);
        if !original.allowed
            || original.workload_id != peer
            || original.operation_id != authorization.operation_id
            || original.platform_client != current.platform_client
            || original.platform_action != current.platform_action
            || original.platform_resources != current.platform_resources
            || workspace_uuid.to_string() != current.platform_workspace_id
            || original.platform_request_hash != request.execution_request_hash
            || original_owner != current_owner
            || stored_canonical != canonical_input_hash
        {
            return Err(Status::not_found("execution unavailable"));
        }
        verify_writer_fence(
            &**connection,
            workspace_uuid,
            row.get(9),
            row.get(10),
            &current.platform_client,
            &current_owner,
            writer_fence,
        )
        .await?;

        let outcome: String = row.get(1);
        let result_hash: Vec<u8> = row.get(3);
        let now_ms: i64 = row.get(11);
        let mut result_reference = String::new();
        let mut result_content_type = String::new();
        let mut result_byte_length = 0u64;
        let mut result_expires_at_unix_ms = 0u64;
        let mut result_available = false;

        if outcome == "succeeded"
            && let Some(retained) = connection
                .query_opt(
                    "SELECT workspace_id,owner_kind,owner_id,client_service,request_hash,result_hash,result_ref,content_type,byte_length,expires_at_ms FROM ofz.platform_execution_results WHERE operation_id=$1",
                    &[&operation_uuid],
                )
                .await
                .map_err(sql_error)?
        {
            let expires_at_ms: i64 = retained.get(9);
            if expires_at_ms <= now_ms {
                let _ = connection
                    .execute(
                        "DELETE FROM ofz.platform_execution_results WHERE operation_id=$1 AND expires_at_ms<=ofz.now_ms()",
                        &[&operation_uuid],
                    )
                    .await;
            } else if retained.get::<_, Uuid>(0) == workspace_uuid
                && retained.get::<_, String>(1) == current_owner.kind()
                && retained.get::<_, String>(2) == current_owner.id()
                && retained.get::<_, String>(3) == current.platform_client
                && retained.get::<_, Vec<u8>>(4) == request.execution_request_hash
                && retained.get::<_, Vec<u8>>(5) == result_hash
            {
                result_reference = retained.get(6);
                result_content_type = retained.get(7);
                result_byte_length = retained.get::<_, i32>(8) as u64;
                result_expires_at_unix_ms = expires_at_ms as u64;
                result_available = true;
            }
        }

        proto::PlatformExecution {
            operation_id: authorization.operation_id.clone(),
            outcome,
            authorization_receipt_id: row.get::<_, Uuid>(0).to_string(),
            execution_receipt_id: row.get::<_, Uuid>(4).to_string(),
            upstream_status: row.get::<_, i32>(2) as u32,
            result_hash,
            request_hash: original.platform_request_hash,
            updated_at_unix_ms: row.get::<_, i64>(6) as u64,
            result_reference,
            result_content_type,
            result_byte_length,
            result_expires_at_unix_ms,
            result_available,
        }
    };
    let decision = authorization::check(database, native, peer, authorization).await?;
    if !decision.allowed {
        return Err(Status::permission_denied(
            "execution lookup authority changed",
        ));
    }
    Ok(proto::GetPlatformExecutionResponse {
        execution: Some(execution),
        decision: Some(decision),
    })
}

pub async fn get_result(
    database: &Database,
    native: &Native,
    results: &ResultStore,
    peer: &str,
    request: proto::GetPlatformExecutionResultRequest,
) -> Result<proto::GetPlatformExecutionResultResponse, Status> {
    Box::pin(get_result_inner(database, native, results, peer, request)).await
}

async fn get_result_inner(
    database: &Database,
    native: &Native,
    results: &ResultStore,
    peer: &str,
    request: proto::GetPlatformExecutionResultRequest,
) -> Result<proto::GetPlatformExecutionResultResponse, Status> {
    if !registry::configured()?.has_role(peer, "relay.executor") {
        return Err(Status::permission_denied("connector executor required"));
    }
    if !results.is_enabled() {
        return Err(Status::failed_precondition(
            "protected execution result storage is not configured",
        ));
    }
    let mut authorization = request
        .authorization
        .ok_or_else(|| Status::invalid_argument("execution result authorization required"))?;
    let expected_ref_hash = ResultStore::validate_reference(&request.result_reference)?;
    let canonical_input_hash = parse_optional_hash(&request.canonical_input_hash)?;
    let writer_fence = parse_writer_fence(request.writer_fence.as_ref())?;
    if request.execution_request_hash.len() != 32
        || authorization.request_hash == request.execution_request_hash
        || !authorization.audit_receipt_id.is_empty()
        || !authorization.reconciliation_action.is_empty()
    {
        return Err(Status::invalid_argument(
            "fresh execution result authorization required",
        ));
    }
    let decision = authorization::check(database, native, peer, authorization.clone()).await?;
    if !decision.allowed {
        return Err(Status::permission_denied("execution result lookup denied"));
    }
    authorization.audit_receipt_id = decision.audit_receipt_id.clone();

    let (execution, plaintext, content_type) = {
        let connection = database
            .pool
            .get()
            .await
            .map_err(|_| Status::unavailable("execution database unavailable"))?;
        let current = connection
            .query_one(
                "SELECT receipt FROM ofz.audit WHERE id=$1",
                &[&decision::parse_uuid(&decision.audit_receipt_id)?],
            )
            .await
            .map_err(sql_error)?;
        let current: proto::AuditReceipt = store::decode(current.get(0))?;
        let operation_uuid = decision::parse_uuid(&authorization.operation_id)?;
        let row = connection
            .query_opt(
                "SELECT e.authorization_receipt_id,e.outcome,e.upstream_status,e.result_hash,e.audit_receipt_id,a.receipt,o.created_at_ms,e.workspace_id,e.canonical_input_hash,e.writer_workspace_uid,e.attempt_generation,ofz.now_ms() FROM ofz.platform_executions e JOIN ofz.audit a ON a.id=e.authorization_receipt_id JOIN ofz.audit o ON o.id=e.audit_receipt_id WHERE e.operation_id=$1",
                &[&operation_uuid],
            )
            .await
            .map_err(sql_error)?
            .ok_or_else(|| Status::not_found("execution unavailable"))?;
        let original: proto::AuditReceipt = store::decode(row.get(5))?;
        let workspace_uuid: Uuid = row.get(7);
        let current_owner = owner(&connection, &current).await?;
        let original_owner = owner(&connection, &original).await?;
        let stored_canonical: Option<Vec<u8>> = row.get(8);
        if !original.allowed
            || original.workload_id != peer
            || original.operation_id != authorization.operation_id
            || original.platform_client != current.platform_client
            || original.platform_action != current.platform_action
            || original.platform_resources != current.platform_resources
            || workspace_uuid.to_string() != current.platform_workspace_id
            || original.platform_request_hash != request.execution_request_hash
            || original_owner != current_owner
            || stored_canonical != canonical_input_hash
        {
            return Err(Status::not_found("execution unavailable"));
        }
        verify_writer_fence(
            &**connection,
            workspace_uuid,
            row.get(9),
            row.get(10),
            &current.platform_client,
            &current_owner,
            writer_fence,
        )
        .await?;

        let outcome: String = row.get(1);
        match outcome.as_str() {
            "withheld" => {
                return Err(Status::permission_denied(
                    "execution result was withheld and cannot be recovered",
                ));
            }
            "succeeded" => {}
            _ => {
                return Err(Status::failed_precondition(
                    "execution has no recoverable succeeded result",
                ));
            }
        }
        let execution_result_hash: Vec<u8> = row.get(3);
        let now_ms: i64 = row.get(11);
        let retained = connection
            .query_opt(
                "SELECT workspace_id,owner_kind,owner_id,client_service,request_hash,result_hash,result_ref,result_ref_hash,content_type,byte_length,sealed,expires_at_ms FROM ofz.platform_execution_results WHERE operation_id=$1",
                &[&operation_uuid],
            )
            .await
            .map_err(sql_error)?
            .ok_or_else(|| {
                Status::not_found(
                    "protected result body is unavailable; receipt alone cannot restore it",
                )
            })?;
        let stored_ref: String = retained.get(6);
        let stored_ref_hash: Vec<u8> = retained.get(7);
        if stored_ref != request.result_reference || stored_ref_hash != expected_ref_hash {
            return Err(Status::not_found("protected result body is unavailable"));
        }
        let expires_at_ms: i64 = retained.get(11);
        if expires_at_ms <= now_ms {
            let _ = connection
                .execute(
                    "DELETE FROM ofz.platform_execution_results WHERE operation_id=$1 AND expires_at_ms<=ofz.now_ms()",
                    &[&operation_uuid],
                )
                .await;
            return Err(Status::failed_precondition(
                "protected result retention expired; receipt alone cannot restore it",
            ));
        }
        let row_workspace: Uuid = retained.get(0);
        let row_owner_kind: String = retained.get(1);
        let row_owner_id: String = retained.get(2);
        let row_client: String = retained.get(3);
        let row_request_hash: Vec<u8> = retained.get(4);
        let row_result_hash: Vec<u8> = retained.get(5);
        let content_type: String = retained.get(8);
        let byte_length: i32 = retained.get(9);
        let sealed: Vec<u8> = retained.get(10);
        if row_workspace != workspace_uuid
            || row_owner_kind != current_owner.kind()
            || row_owner_id != current_owner.id()
            || row_client != current.platform_client
            || row_request_hash != request.execution_request_hash
            || row_result_hash != execution_result_hash
        {
            return Err(Status::data_loss(
                "protected result scope verification failed",
            ));
        }
        let binding = ResultBinding {
            operation_id: operation_uuid,
            workspace_id: workspace_uuid,
            owner_kind: current_owner.kind(),
            owner_id: current_owner.id(),
            client_service: &current.platform_client,
            request_hash: &request.execution_request_hash,
            result_hash: &execution_result_hash,
            result_ref_hash: &expected_ref_hash,
            content_type: &content_type,
            byte_length: byte_length as usize,
            expires_at_ms,
        };
        let plaintext = results.open(&binding, &sealed)?;
        let execution = proto::PlatformExecution {
            operation_id: authorization.operation_id.clone(),
            outcome,
            authorization_receipt_id: row.get::<_, Uuid>(0).to_string(),
            execution_receipt_id: row.get::<_, Uuid>(4).to_string(),
            upstream_status: row.get::<_, i32>(2) as u32,
            result_hash: execution_result_hash,
            request_hash: original.platform_request_hash,
            updated_at_unix_ms: row.get::<_, i64>(6) as u64,
            result_reference: stored_ref,
            result_content_type: content_type.clone(),
            result_byte_length: byte_length as u64,
            result_expires_at_unix_ms: expires_at_ms as u64,
            result_available: true,
        };
        (execution, plaintext, content_type)
    };

    let decision = authorization::check(database, native, peer, authorization).await?;
    if !decision.allowed {
        return Err(Status::permission_denied(
            "execution result authority changed",
        ));
    }
    Ok(proto::GetPlatformExecutionResultResponse {
        execution: Some(execution),
        decision: Some(decision),
        result: plaintext,
        content_type,
    })
}
