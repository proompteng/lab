use std::collections::BTreeSet;

use tonic::Status;
use uuid::Uuid;

use super::{authorization, onboarding};
use crate::{
    decision,
    native::{Check, Native},
    policy, proto, registry,
    store::{self, Database, State, sql_error},
};

const DEFAULT_RUN_GRANT_TTL_MS: u64 = 3_600_000;
const DEFAULT_SWARM_GRANT_TTL_MS: u64 = 28_800_000;
const MAX_GRANT_TTL_MS: u64 = 86_400_000;
const DEFAULT_MEMBER_LEASE_TTL_MS: u64 = 1_800_000;
const MAX_MEMBER_LEASE_TTL_MS: u64 = 3_600_000;
const LAUNCH_RECEIPT_TTL_MS: u64 = 120_000;

pub(crate) const RESERVED_CONTROL_PLANE_PRINCIPALS: &[&str] = &[
    "system:serviceaccount:agents:agents-sa",
    "system:serviceaccount:agents:agents-swarm",
    "system:serviceaccount:agents:agents-provider-admission",
];

pub(crate) fn is_forbidden_human_principal(principal: &str) -> bool {
    RESERVED_CONTROL_PLANE_PRINCIPALS.contains(&principal)
        || principal.starts_with("system:")
        || principal.eq_ignore_ascii_case("admin")
}

// Only the admission service may attest this workload. It is never a human
// principal binding. Keep the submitting service in the grant and audit trail.
const PRIVATE_API: &str = "system:serviceaccount:agents:agents-sa";

fn private_ultra_submission(request: &proto::AuthorizeAgentProviderRequest) -> bool {
    request.action == "create"
        && request.namespace == "agents"
        && request.agent_ref == "agy-ultra"
        && request.provider_resource_id == "agents/agy-ultra"
        && request.provider_account == "personal-google-ai"
        && request
            .principal
            .as_ref()
            .is_some_and(|p| p.issuer_namespace == "agents-api" && p.principal == PRIVATE_API)
}

async fn private_ultra_issuer(connection: &tokio_postgres::Client) -> Result<String, Status> {
    let registry = registry::configured()?;
    let resource = registry
        .resource_workspace("agents.provider", "agents/agy-ultra")?
        .resources
        .iter()
        .find(|r| r.kind == "agents.provider" && r.id == "agents/agy-ultra")
        .ok_or_else(|| Status::permission_denied("Ultra provider is not registered"))?;
    let [owner] = resource.initial_owner_grants.as_slice() else {
        return Err(Status::permission_denied(
            "Ultra requires a single registered owner",
        ));
    };
    let owner_id = policy::github_human_id(&owner.github_id)?;
    let binding = registry
        .initial_principal_bindings
        .iter()
        .find(|b| b.issuer_namespace == "kubernetes" && b.github_id == owner.github_id)
        .ok_or_else(|| Status::permission_denied("Ultra owner binding is not configured"))?;
    let (bound, _) = resolve_principal(
        connection,
        Some(&proto::AgentProviderPrincipal {
            issuer_namespace: binding.issuer_namespace.clone(),
            principal: binding.principal.clone(),
        }),
    )
    .await?;
    if bound != owner_id {
        return Err(Status::permission_denied("Ultra owner binding has changed"));
    }
    Ok(owner_id)
}

fn valid_namespace(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.as_bytes()[value.len() - 1].is_ascii_alphanumeric()
}

fn valid_token(value: &str, max_len: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_graphic() && byte != b' ')
}

fn valid_optional_token(value: &str, max_len: usize) -> bool {
    value.is_empty() || valid_token(value, max_len)
}

fn valid_provider_resource_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/_|-=+".contains(&byte))
}

fn clamp_ttl_ms(requested_seconds: u64, default_ms: u64, max_ms: u64) -> u64 {
    if requested_seconds == 0 {
        return default_ms;
    }
    requested_seconds.saturating_mul(1000).clamp(60_000, max_ms)
}

fn model_permitted(allowed_models: &[String], requested_model: &str) -> bool {
    if allowed_models.is_empty() {
        requested_model.is_empty()
    } else {
        !requested_model.is_empty() && allowed_models.iter().any(|model| model == requested_model)
    }
}

fn provider_checks(
    provider_resource_id: &str,
    human_id: &str,
    permissions: &[&str],
) -> Result<Vec<Check>, Status> {
    if !valid_provider_resource_id(provider_resource_id) {
        return Err(Status::invalid_argument("invalid provider resource id"));
    }
    let mut checks = vec![Check::new("platform", "lab", "admit", "human", human_id)];
    for permission in permissions {
        checks.push(Check::new(
            "agents_provider",
            provider_resource_id,
            permission,
            "human",
            human_id,
        ));
    }
    Ok(checks)
}

async fn resolve_principal(
    connection: &tokio_postgres::Client,
    principal: Option<&proto::AgentProviderPrincipal>,
) -> Result<(String, String), Status> {
    let principal = principal
        .ok_or_else(|| Status::unauthenticated("verified originating principal required"))?;
    if !matches!(principal.issuer_namespace.as_str(), "kubernetes" | "oidc")
        || !valid_token(&principal.principal, 256)
    {
        return Err(Status::invalid_argument(
            "invalid originating principal format",
        ));
    }
    if is_forbidden_human_principal(&principal.principal) {
        return Err(Status::permission_denied(
            "shared service accounts and generic admin principals cannot assert personal human provider authority",
        ));
    }
    let row = connection
        .query_opt(
            "SELECT human_id FROM ofz.principal_bindings WHERE issuer_namespace=$1 AND principal=$2 AND enabled",
            &[&principal.issuer_namespace, &principal.principal],
        )
        .await
        .map_err(sql_error)?
        .ok_or_else(|| {
            Status::permission_denied("originating principal is not bound to an Ofz human identity")
        })?;
    let human_id: String = row.get(0);
    Ok((human_id, principal.principal.clone()))
}

fn audit_context(
    human_id: Option<&str>,
    workload_id: &str,
    operation_id: &str,
    grant_id: &str,
    now_ms: u64,
) -> proto::RequestContext {
    let identity = match human_id {
        Some(id) if !id.is_empty() => proto::actor::Identity::HumanId(id.into()),
        _ => proto::actor::Identity::WorkloadId(workload_id.into()),
    };
    proto::RequestContext {
        actor: Some(proto::Actor {
            identity: Some(identity),
        }),
        grant_id: grant_id.into(),
        trace_id: operation_id.into(),
        deadline_unix_ms: now_ms + 25_000,
        contract_version: crate::CONTRACT_VERSION,
        ..Default::default()
    }
}

struct DecisionAudit<'a> {
    peer: &'a str,
    context: &'a proto::RequestContext,
    operation_id: &'a str,
    platform_action: &'a str,
    resources: Vec<String>,
    target: &'a str,
    checks: &'a [Check],
    initial_state: &'a State,
    allowed: bool,
    revision: String,
    valid_until: u64,
}

async fn record_decision(
    database: &Database,
    native: &Native,
    audit: DecisionAudit<'_>,
) -> Result<proto::PlatformDecision, Status> {
    let DecisionAudit {
        peer,
        context,
        operation_id,
        platform_action,
        resources,
        target,
        checks,
        initial_state,
        allowed,
        revision,
        valid_until,
    } = audit;
    let mut receipt = store::receipt(
        context,
        peer,
        policy::platform(),
        proto::Action::PolicyCheck,
        allowed,
        operation_id,
        "agent provider authorization",
    );
    receipt.revision = revision.clone();
    receipt.recovery_generation = initial_state.recovery_generation;
    receipt.platform_action = platform_action.into();
    receipt.platform_resources = resources;
    receipt.platform_client = registry::configured()?
        .service(peer)
        .map(|service| service.id.clone())
        .unwrap_or_default();
    let recorded = database.audit(&receipt, target).await?;
    if !allowed {
        return Ok(proto::PlatformDecision {
            allowed: false,
            revision,
            audit_receipt_id: recorded,
            valid_until_unix_ms: valid_until,
            recovery_generation: initial_state.recovery_generation,
        });
    }
    let current = database.state().await?;
    if current.fenced
        || !current.archive_healthy
        || current.version != initial_state.version
        || current.recovery_generation != initial_state.recovery_generation
    {
        return Err(Status::permission_denied(
            "platform authority changed during provider authorization",
        ));
    }
    if !checks.is_empty() && !native.check(checks).await?.0 {
        return Err(Status::permission_denied(
            "provider authorization was revoked during decision",
        ));
    }
    onboarding::verify(database).await?;
    Ok(proto::PlatformDecision {
        allowed: true,
        revision,
        audit_receipt_id: recorded,
        valid_until_unix_ms: valid_until,
        recovery_generation: current.recovery_generation,
    })
}

fn require_role(
    peer: &str,
    allowed_roles: &[&str],
) -> Result<&'static registry::ServiceRegistration, Status> {
    let registry = registry::configured()?;
    let service = registry
        .service(peer)
        .ok_or_else(|| Status::permission_denied("registered service required"))?;
    if !allowed_roles
        .iter()
        .any(|role| service.roles.iter().any(|candidate| candidate == role))
    {
        return Err(Status::permission_denied(
            "caller workload is not authorized for this provider authorization stage",
        ));
    }
    Ok(service)
}

fn denied_response(
    decision: proto::PlatformDecision,
    reason: impl Into<String>,
) -> proto::AuthorizeAgentProviderResponse {
    proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: String::new(),
        lease_id: String::new(),
        issuer_human_id: String::new(),
        expires_at_unix_ms: 0,
        reason: reason.into(),
    }
}

pub async fn authorize(
    database: &Database,
    native: &Native,
    peer: &str,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    onboarding::verify(database).await?;
    let operation_uuid = decision::parse_uuid(&request.operation_id)?;
    if !valid_namespace(&request.namespace) {
        return Err(Status::invalid_argument("valid namespace required"));
    }
    let stage = proto::AgentProviderStage::try_from(request.stage)
        .map_err(|_| Status::invalid_argument("unknown agent provider authorization stage"))?;
    let state = database.state().await?;
    if state.fenced || !state.archive_healthy {
        return Err(Status::unavailable(
            "provider authorization is unavailable while platform is fenced",
        ));
    }
    match stage {
        proto::AgentProviderStage::Unspecified => Err(Status::invalid_argument(
            "agent provider authorization stage required",
        )),
        proto::AgentProviderStage::RunAdmission => {
            Box::pin(authorize_run_admission(
                database,
                native,
                peer,
                operation_uuid,
                &state,
                request,
            ))
            .await
        }
        proto::AgentProviderStage::SwarmAdmission => {
            Box::pin(authorize_swarm_admission(
                database,
                native,
                peer,
                operation_uuid,
                &state,
                request,
            ))
            .await
        }
        proto::AgentProviderStage::SwarmAction => {
            Box::pin(authorize_swarm_action(
                database,
                native,
                peer,
                operation_uuid,
                &state,
                request,
            ))
            .await
        }
        proto::AgentProviderStage::LaunchRecheck => {
            Box::pin(authorize_launch_recheck(
                database,
                native,
                peer,
                operation_uuid,
                &state,
                request,
            ))
            .await
        }
        proto::AgentProviderStage::JobAdmission => {
            Box::pin(authorize_job_admission(
                database,
                native,
                peer,
                operation_uuid,
                &state,
                request,
            ))
            .await
        }
        proto::AgentProviderStage::InteractiveAccess => {
            Box::pin(authorize_direct_permission(
                database,
                native,
                peer,
                &state,
                request,
                "interactive",
                "agents.provider.interactive",
            ))
            .await
        }
        proto::AgentProviderStage::ProviderAdmin => {
            Box::pin(authorize_direct_permission(
                database,
                native,
                peer,
                &state,
                request,
                "administer",
                "agents.provider.administer",
            ))
            .await
        }
    }
}

async fn authorize_direct_permission(
    database: &Database,
    native: &Native,
    peer: &str,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
    permission: &str,
    platform_action: &str,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    require_role(peer, &["agents.admission"])?;
    if !valid_provider_resource_id(&request.provider_resource_id)
        || !valid_token(&request.provider_account, 256)
        || !valid_token(&request.resource_name, 253)
    {
        return Err(Status::invalid_argument(
            "provider resource, account and target resource name required",
        ));
    }
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;
    let (human_id, principal_name) =
        match resolve_principal(&connection, request.principal.as_ref()).await {
            Ok(resolved) => resolved,
            Err(error) => {
                let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
                let decision = record_decision(
                    database,
                    native,
                    DecisionAudit {
                        peer,
                        context: &context,
                        operation_id: &request.operation_id,
                        platform_action,
                        resources: vec![format!(
                            "agents.provider/{}#{}",
                            request.provider_resource_id, request.provider_account
                        )],
                        target: &format!(
                            "{}:{}/{}",
                            platform_action, request.namespace, request.resource_name
                        ),
                        checks: &[],
                        initial_state: state,
                        allowed: false,
                        revision: String::new(),
                        valid_until: state.now_ms,
                    },
                )
                .await?;
                return Ok(denied_response(decision, error.message()));
            }
        };
    let checks = provider_checks(&request.provider_resource_id, &human_id, &[permission])?;
    let (allowed, revision) = native.check(&checks).await?;
    let context = audit_context(
        Some(&human_id),
        peer,
        &request.operation_id,
        "",
        state.now_ms,
    );
    let valid_until = state.now_ms + 30_000;
    let target = serde_json::to_string(&(
        platform_action,
        &principal_name,
        &request.namespace,
        &request.resource_name,
        &request.provider_resource_id,
        &request.provider_account,
    ))
    .map_err(|_| Status::invalid_argument("invalid audit binding"))?;
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action,
            resources: vec![format!(
                "agents.provider/{}#{}",
                request.provider_resource_id, request.provider_account
            )],
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed,
            revision,
            valid_until,
        },
    )
    .await?;
    if !allowed {
        return Ok(denied_response(
            decision,
            format!("principal lacks {platform_action} authority on provider"),
        ));
    }
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: String::new(),
        lease_id: String::new(),
        issuer_human_id: human_id,
        expires_at_unix_ms: valid_until,
        reason: String::new(),
    })
}

async fn authorize_swarm_delete(
    database: &Database,
    native: &Native,
    peer: &str,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    if !valid_token(&request.resource_name, 253)
        || !valid_token(&request.resource_uid, 128)
        || request.swarm_scopes.is_empty()
        || request.swarm_scopes.len() > 32
    {
        return Err(Status::invalid_argument(
            "swarm name, immutable UID and bounded provider scopes required",
        ));
    }
    let mut seen_scopes = BTreeSet::new();
    for scope in &request.swarm_scopes {
        if !valid_provider_resource_id(&scope.provider_resource_id)
            || !valid_token(&scope.provider_account, 256)
            || !seen_scopes.insert((&scope.provider_resource_id, &scope.provider_account))
        {
            return Err(Status::invalid_argument(
                "invalid or duplicate swarm provider scope",
            ));
        }
    }
    let resources: Vec<String> = request
        .swarm_scopes
        .iter()
        .map(|scope| {
            format!(
                "agents.provider/{}#{}",
                scope.provider_resource_id, scope.provider_account
            )
        })
        .collect();
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;
    let (human_id, principal_name) =
        match resolve_principal(&connection, request.principal.as_ref()).await {
            Ok(resolved) => resolved,
            Err(error) => {
                let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
                let decision = record_decision(
                    database,
                    native,
                    DecisionAudit {
                        peer,
                        context: &context,
                        operation_id: &request.operation_id,
                        platform_action: "agents.provider.swarm.delete",
                        resources,
                        target: &format!("swarm:{}/{}", request.namespace, request.resource_uid),
                        checks: &[],
                        initial_state: state,
                        allowed: false,
                        revision: String::new(),
                        valid_until: state.now_ms,
                    },
                )
                .await?;
                return Ok(denied_response(decision, error.message()));
            }
        };
    let admit_check = vec![Check::new("platform", "lab", "admit", "human", &human_id)];
    let mut admin_checks = admit_check.clone();
    for scope in &request.swarm_scopes {
        admin_checks.push(Check::new(
            "agents_provider",
            &scope.provider_resource_id,
            "administer",
            "human",
            &human_id,
        ));
    }
    let (admitted, rev_admit) = native.check(&admit_check).await?;
    let (is_admin, rev_admin) = if admitted {
        native.check(&admin_checks).await?
    } else {
        (false, rev_admit.clone())
    };
    let rows = connection
        .query(
            "SELECT issuer_human_id FROM ofz.agent_provider_grants WHERE subject_kind='swarm' AND namespace=$1 AND resource_uid=$2",
            &[&request.namespace, &request.resource_uid],
        )
        .await
        .map_err(sql_error)?;
    let owns_grant = !rows.is_empty() && rows.iter().all(|row| row.get::<_, String>(0) == human_id);
    let allowed = admitted && (is_admin || owns_grant);
    let (checks, revision) = if is_admin {
        (admin_checks, rev_admin)
    } else if admitted && owns_grant {
        (admit_check, rev_admit)
    } else {
        (admin_checks, rev_admin)
    };
    let target = serde_json::to_string(&(
        "swarm_delete",
        &principal_name,
        &request.namespace,
        &request.resource_name,
        &request.resource_uid,
        &resources,
    ))
    .map_err(|_| Status::invalid_argument("invalid swarm delete audit binding"))?;
    let context = audit_context(
        Some(&human_id),
        peer,
        &request.operation_id,
        "",
        state.now_ms,
    );
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action: "agents.provider.swarm.delete",
            resources,
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed,
            revision,
            valid_until: state.now_ms + 30_000,
        },
    )
    .await?;
    if !allowed {
        return Ok(denied_response(
            decision,
            "only the originating Swarm owner or a provider administrator may delete this Swarm",
        ));
    }
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: String::new(),
        lease_id: String::new(),
        issuer_human_id: human_id,
        expires_at_unix_ms: state.now_ms + 30_000,
        reason: String::new(),
    })
}

async fn authorize_run_delete(
    database: &Database,
    native: &Native,
    peer: &str,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    if !valid_token(&request.resource_name, 253)
        || !valid_token(&request.resource_uid, 128)
        || !valid_optional_token(&request.agent_ref, 253)
        || !valid_optional_token(&request.swarm_uid, 128)
        || !valid_provider_resource_id(&request.provider_resource_id)
        || !valid_token(&request.provider_account, 256)
    {
        return Err(Status::invalid_argument(
            "AgentRun identity, provider resource and account required",
        ));
    }
    let resources = vec![format!(
        "agents.provider/{}#{}",
        request.provider_resource_id, request.provider_account
    )];
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;
    let (human_id, principal_name) =
        match resolve_principal(&connection, request.principal.as_ref()).await {
            Ok(resolved) => resolved,
            Err(error) => {
                let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
                let decision = record_decision(
                    database,
                    native,
                    DecisionAudit {
                        peer,
                        context: &context,
                        operation_id: &request.operation_id,
                        platform_action: "agents.provider.run.delete",
                        resources,
                        target: &format!(
                            "agent_run:{}/{}",
                            request.namespace, request.resource_uid
                        ),
                        checks: &[],
                        initial_state: state,
                        allowed: false,
                        revision: String::new(),
                        valid_until: state.now_ms,
                    },
                )
                .await?;
                return Ok(denied_response(decision, error.message()));
            }
        };
    let admit_check = vec![Check::new("platform", "lab", "admit", "human", &human_id)];
    let admin_checks = provider_checks(&request.provider_resource_id, &human_id, &["administer"])?;
    let (admitted, rev_admit) = native.check(&admit_check).await?;
    let (is_admin, rev_admin) = if admitted {
        native.check(&admin_checks).await?
    } else {
        (false, rev_admit.clone())
    };
    let (subject_kind, grant_uid) = if request.swarm_uid.is_empty() {
        ("agent_run", request.resource_uid.as_str())
    } else {
        ("swarm", request.swarm_uid.as_str())
    };
    let rows = connection
        .query(
            "SELECT issuer_human_id FROM ofz.agent_provider_grants WHERE subject_kind=$1 AND namespace=$2 AND resource_uid=$3 AND provider_resource_id=$4 AND provider_account=$5",
            &[
                &subject_kind,
                &request.namespace,
                &grant_uid,
                &request.provider_resource_id,
                &request.provider_account,
            ],
        )
        .await
        .map_err(sql_error)?;
    let owns_grant = !rows.is_empty() && rows.iter().all(|row| row.get::<_, String>(0) == human_id);
    let allowed = admitted && (is_admin || owns_grant);
    let (checks, revision) = if is_admin {
        (admin_checks, rev_admin)
    } else if admitted && owns_grant {
        (admit_check, rev_admit)
    } else {
        (admin_checks, rev_admin)
    };
    let target = serde_json::to_string(&(
        "run_delete",
        &principal_name,
        &request.namespace,
        &request.resource_name,
        &request.resource_uid,
        &request.swarm_uid,
        &request.provider_resource_id,
        &request.provider_account,
    ))
    .map_err(|_| Status::invalid_argument("invalid run delete audit binding"))?;
    let context = audit_context(
        Some(&human_id),
        peer,
        &request.operation_id,
        "",
        state.now_ms,
    );
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action: "agents.provider.run.delete",
            resources,
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed,
            revision,
            valid_until: state.now_ms + 30_000,
        },
    )
    .await?;
    if !allowed {
        return Ok(denied_response(
            decision,
            "only the originating AgentRun owner or a provider administrator may delete this AgentRun",
        ));
    }
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: String::new(),
        lease_id: String::new(),
        issuer_human_id: human_id,
        expires_at_unix_ms: state.now_ms + 30_000,
        reason: String::new(),
    })
}

async fn authorize_swarm_admission(
    database: &Database,
    native: &Native,
    peer: &str,
    operation_uuid: Uuid,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    require_role(peer, &["agents.admission"])?;
    if request.action == "delete" {
        return Box::pin(authorize_swarm_delete(
            database, native, peer, state, request,
        ))
        .await;
    }
    if !valid_token(&request.resource_name, 253)
        || !valid_token(&request.resource_uid, 128)
        || request.swarm_scopes.is_empty()
        || request.swarm_scopes.len() > 32
    {
        return Err(Status::invalid_argument(
            "swarm name, immutable UID and bounded provider scopes required",
        ));
    }
    let mut seen_scopes = BTreeSet::new();
    for scope in &request.swarm_scopes {
        if !valid_provider_resource_id(&scope.provider_resource_id)
            || !valid_token(&scope.provider_account, 256)
            || scope.allowed_agents.is_empty()
            || scope.allowed_agents.len() > 32
            || scope.allowed_models.len() > 32
            || scope
                .allowed_agents
                .iter()
                .any(|agent| !valid_token(agent, 253))
            || scope
                .allowed_models
                .iter()
                .any(|model| !valid_token(model, 128))
            || !seen_scopes.insert((&scope.provider_resource_id, &scope.provider_account))
        {
            return Err(Status::invalid_argument(
                "invalid or duplicate swarm provider scope",
            ));
        }
    }
    let mut connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;
    let (human_id, principal_name) =
        match resolve_principal(&connection, request.principal.as_ref()).await {
            Ok(resolved) => resolved,
            Err(error) => {
                let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
                let decision = record_decision(
                    database,
                    native,
                    DecisionAudit {
                        peer,
                        context: &context,
                        operation_id: &request.operation_id,
                        platform_action: "agents.provider.swarm.create",
                        resources: request
                            .swarm_scopes
                            .iter()
                            .map(|scope| {
                                format!(
                                    "agents.provider/{}#{}",
                                    scope.provider_resource_id, scope.provider_account
                                )
                            })
                            .collect(),
                        target: &format!("swarm:{}/{}", request.namespace, request.resource_uid),
                        checks: &[],
                        initial_state: state,
                        allowed: false,
                        revision: String::new(),
                        valid_until: state.now_ms,
                    },
                )
                .await?;
                return Ok(denied_response(decision, error.message()));
            }
        };
    let mut checks = vec![Check::new("platform", "lab", "admit", "human", &human_id)];
    for scope in &request.swarm_scopes {
        checks.push(Check::new(
            "agents_provider",
            &scope.provider_resource_id,
            "use",
            "human",
            &human_id,
        ));
        checks.push(Check::new(
            "agents_provider",
            &scope.provider_resource_id,
            "delegate",
            "human",
            &human_id,
        ));
    }
    let (allowed, revision) = native.check(&checks).await?;
    let resources: Vec<String> = request
        .swarm_scopes
        .iter()
        .map(|scope| {
            format!(
                "agents.provider/{}#{}",
                scope.provider_resource_id, scope.provider_account
            )
        })
        .collect();
    let target = serde_json::to_string(&(
        "swarm_admission",
        &principal_name,
        &request.namespace,
        &request.resource_name,
        &request.resource_uid,
        &resources,
    ))
    .map_err(|_| Status::invalid_argument("invalid swarm audit binding"))?;
    if !allowed {
        let context = audit_context(
            Some(&human_id),
            peer,
            &request.operation_id,
            "",
            state.now_ms,
        );
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: "agents.provider.swarm.create",
                resources,
                target: &target,
                checks: &checks,
                initial_state: state,
                allowed: false,
                revision,
                valid_until: state.now_ms,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "originating principal lacks provider use and delegate permissions for Swarm",
        ));
    }
    let ttl_ms = clamp_ttl_ms(
        request.ttl_seconds,
        DEFAULT_SWARM_GRANT_TTL_MS,
        MAX_GRANT_TTL_MS,
    );
    let expires_at_ms = state.now_ms + ttl_ms;
    let allowed_actions = store::encode(&vec![
        "create", "add", "model", "restart", "resume", "delegate", "launch", "board", "update",
    ])?;
    let mut primary_grant_id = String::new();
    if !request.dry_run {
        let tx = connection.transaction().await.map_err(sql_error)?;
        for (index, scope) in request.swarm_scopes.iter().enumerate() {
            let grant_id = Uuid::new_v4();
            let scope_operation_id = if index == 0 {
                operation_uuid
            } else {
                Uuid::new_v4()
            };
            let mut agents = scope.allowed_agents.clone();
            agents.sort();
            agents.dedup();
            let mut models = scope.allowed_models.clone();
            models.sort();
            models.dedup();
            let existing = tx
                .query_opt(
                    "SELECT id,issuer_human_id,expires_at_ms,revoked,recovery_generation FROM ofz.agent_provider_grants WHERE subject_kind='swarm' AND namespace=$1 AND resource_uid=$2 AND provider_resource_id=$3 AND provider_account=$4",
                    &[
                        &request.namespace,
                        &request.resource_uid,
                        &scope.provider_resource_id,
                        &scope.provider_account,
                    ],
                )
                .await
                .map_err(sql_error)?;
            let effective_id = if let Some(row) = existing {
                if row.get::<_, String>(1) != human_id
                    || row.get::<_, bool>(3)
                    || row.get::<_, i64>(4) as u64 != state.recovery_generation
                {
                    return Err(Status::permission_denied(
                        "conflicting or revoked Swarm provider grant already exists",
                    ));
                }
                row.get::<_, Uuid>(0)
            } else {
                tx.execute(
                    "INSERT INTO ofz.agent_provider_grants(id,operation_id,subject_kind,namespace,resource_name,resource_uid,issuer_human_id,originating_principal,provider_resource_id,provider_account,allowed_agents,allowed_models,allowed_actions,expires_at_ms,recovery_generation) VALUES($1,$2,'swarm',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
                    &[
                        &grant_id,
                        &scope_operation_id,
                        &request.namespace,
                        &request.resource_name,
                        &request.resource_uid,
                        &human_id,
                        &principal_name,
                        &scope.provider_resource_id,
                        &scope.provider_account,
                        &store::encode(&agents)?,
                        &store::encode(&models)?,
                        &allowed_actions,
                        &(expires_at_ms as i64),
                        &(state.recovery_generation as i64),
                    ],
                )
                .await
                .map_err(sql_error)?;
                grant_id
            };
            if index == 0 {
                primary_grant_id = effective_id.to_string();
            }
        }
        tx.commit().await.map_err(sql_error)?;
    }
    let context = audit_context(
        Some(&human_id),
        peer,
        &request.operation_id,
        &primary_grant_id,
        state.now_ms,
    );
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action: "agents.provider.swarm.create",
            resources,
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed: true,
            revision,
            valid_until: expires_at_ms,
        },
    )
    .await?;
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: primary_grant_id,
        lease_id: String::new(),
        issuer_human_id: human_id,
        expires_at_unix_ms: expires_at_ms,
        reason: String::new(),
    })
}

async fn authorize_run_admission(
    database: &Database,
    native: &Native,
    peer: &str,
    operation_uuid: Uuid,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    require_role(peer, &["agents.admission"])?;
    if request.action == "delete" {
        return Box::pin(authorize_run_delete(database, native, peer, state, request)).await;
    }
    if !valid_token(&request.resource_name, 253)
        || !valid_token(&request.resource_uid, 128)
        || !valid_token(&request.agent_ref, 253)
        || !valid_provider_resource_id(&request.provider_resource_id)
        || !valid_token(&request.provider_account, 256)
        || !valid_optional_token(&request.model, 128)
    {
        return Err(Status::invalid_argument(
            "AgentRun identity, agentRef, provider resource and account required",
        ));
    }
    let is_swarm_member = !request.swarm_uid.is_empty() || !request.lease_id.is_empty();
    let resources = vec![format!(
        "agents.provider/{}#{}",
        request.provider_resource_id, request.provider_account
    )];
    let mut connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;

    if is_swarm_member {
        if !valid_token(&request.swarm_uid, 128)
            || !valid_token(&request.member_name, 64)
            || !valid_token(&request.run_nonce, 128)
            || request.lease_id.is_empty()
        {
            return Err(Status::invalid_argument(
                "Swarm member AgentRun admission requires swarm_uid, member_name, run_nonce and lease_id",
            ));
        }
        let lease_uuid = match decision::parse_uuid(&request.lease_id) {
            Ok(id) => id,
            Err(_) => {
                let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
                let decision = record_decision(
                    database,
                    native,
                    DecisionAudit {
                        peer,
                        context: &context,
                        operation_id: &request.operation_id,
                        platform_action: "agents.provider.swarm.run.admit",
                        resources,
                        target: &format!("run:{}/{}", request.namespace, request.resource_uid),
                        checks: &[],
                        initial_state: state,
                        allowed: false,
                        revision: String::new(),
                        valid_until: state.now_ms,
                    },
                )
                .await?;
                return Ok(denied_response(
                    decision,
                    "malformed Swarm provider lease id",
                ));
            }
        };
        let tx = connection.transaction().await.map_err(sql_error)?;
        let row = tx
            .query_opt(
                "SELECT l.grant_id,l.namespace,l.swarm_uid,l.member_name,l.run_name,l.run_uid,l.run_nonce,l.agent_ref,l.provider_resource_id,l.provider_account,l.model,l.expires_at_ms,l.recovery_generation,l.revoked,g.issuer_human_id,g.expires_at_ms,g.recovery_generation,g.revoked,g.allowed_agents,g.allowed_models FROM ofz.agent_provider_leases l JOIN ofz.agent_provider_grants g ON g.id=l.grant_id WHERE l.id=$1 AND l.lease_kind='swarm_member' FOR UPDATE",
                &[&lease_uuid],
            )
            .await
            .map_err(sql_error)?;
        let Some(row) = row else {
            tx.rollback().await.map_err(sql_error)?;
            let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.swarm.run.admit",
                    resources,
                    target: &format!("run:{}/{}", request.namespace, request.resource_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: state.now_ms,
                },
            )
            .await?;
            return Ok(denied_response(
                decision,
                "unknown or absent Swarm provider lease",
            ));
        };
        let grant_id: Uuid = row.get(0);
        let issuer_human_id: String = row.get(14);
        let lease_expires: u64 = row.get::<_, i64>(11) as u64;
        let grant_expires: u64 = row.get::<_, i64>(15) as u64;
        let effective_expiry = lease_expires.min(grant_expires);
        let bound_run_uid: String = row.get(5);
        let allowed_agents: Vec<String> = store::decode(row.get(18))?;
        let allowed_models: Vec<String> = store::decode(row.get(19))?;
        let mismatch = row.get::<_, String>(1) != request.namespace
            || row.get::<_, String>(2) != request.swarm_uid
            || row.get::<_, String>(3) != request.member_name
            || row.get::<_, String>(4) != request.resource_name
            || row.get::<_, String>(6) != request.run_nonce
            || row.get::<_, String>(7) != request.agent_ref
            || row.get::<_, String>(8) != request.provider_resource_id
            || row.get::<_, String>(9) != request.provider_account
            || row.get::<_, String>(10) != request.model
            || !allowed_agents
                .iter()
                .any(|agent| agent == &request.agent_ref)
            || !model_permitted(&allowed_models, &request.model);
        let stale_or_revoked = row.get::<_, bool>(13)
            || row.get::<_, bool>(17)
            || row.get::<_, i64>(12) as u64 != state.recovery_generation
            || row.get::<_, i64>(16) as u64 != state.recovery_generation
            || effective_expiry <= state.now_ms
            || (!bound_run_uid.is_empty() && bound_run_uid != request.resource_uid);
        if mismatch || stale_or_revoked {
            tx.rollback().await.map_err(sql_error)?;
            let context = audit_context(
                Some(&issuer_human_id),
                peer,
                &request.operation_id,
                &grant_id.to_string(),
                state.now_ms,
            );
            let reason = if mismatch {
                "Swarm provider lease does not match member assignment or provider scope"
            } else {
                "Swarm provider lease or parent grant is revoked, expired, or already bound"
            };
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.swarm.run.admit",
                    resources,
                    target: &format!("run:{}/{}", request.namespace, request.resource_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: effective_expiry,
                },
            )
            .await?;
            return Ok(denied_response(decision, reason));
        }
        let checks = provider_checks(
            &request.provider_resource_id,
            &issuer_human_id,
            &["use", "delegate"],
        )?;
        let (allowed, revision) = native.check(&checks).await?;
        if !allowed {
            tx.rollback().await.map_err(sql_error)?;
            let context = audit_context(
                Some(&issuer_human_id),
                peer,
                &request.operation_id,
                &grant_id.to_string(),
                state.now_ms,
            );
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.swarm.run.admit",
                    resources,
                    target: &format!("run:{}/{}", request.namespace, request.resource_uid),
                    checks: &checks,
                    initial_state: state,
                    allowed: false,
                    revision,
                    valid_until: effective_expiry,
                },
            )
            .await?;
            return Ok(denied_response(
                decision,
                "Swarm issuer no longer holds provider use and delegate authority",
            ));
        }
        if request.dry_run {
            tx.rollback().await.map_err(sql_error)?;
        } else {
            if bound_run_uid.is_empty() {
                tx.execute(
                    "UPDATE ofz.agent_provider_leases SET run_uid=$2, bound_at_ms=ofz.now_ms() WHERE id=$1 AND run_uid=''",
                    &[&lease_uuid, &request.resource_uid],
                )
                .await
                .map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)?;
        }
        let context = audit_context(
            Some(&issuer_human_id),
            peer,
            &request.operation_id,
            &grant_id.to_string(),
            state.now_ms,
        );
        let target = serde_json::to_string(&(
            "swarm_run_admission",
            &request.namespace,
            &request.swarm_uid,
            &request.member_name,
            &request.resource_name,
            &request.resource_uid,
            &request.provider_resource_id,
            &request.provider_account,
            &request.model,
        ))
        .map_err(|_| Status::invalid_argument("invalid audit binding"))?;
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: "agents.provider.swarm.run.admit",
                resources,
                target: &target,
                checks: &checks,
                initial_state: state,
                allowed: true,
                revision,
                valid_until: effective_expiry,
            },
        )
        .await?;
        return Ok(proto::AuthorizeAgentProviderResponse {
            decision: Some(decision),
            grant_id: grant_id.to_string(),
            lease_id: lease_uuid.to_string(),
            issuer_human_id,
            expires_at_unix_ms: effective_expiry,
            reason: String::new(),
        });
    }

    let delegated = private_ultra_submission(&request);
    let issuer = if delegated {
        private_ultra_issuer(&connection)
            .await
            .map(|id| (id, PRIVATE_API.to_owned()))
    } else {
        resolve_principal(&connection, request.principal.as_ref()).await
    };
    let (human_id, principal_name) = match issuer {
        Ok(resolved) => resolved,
        Err(error) => {
            let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.run.create",
                    resources,
                    target: &format!("run:{}/{}", request.namespace, request.resource_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: state.now_ms,
                },
            )
            .await?;
            return Ok(denied_response(decision, error.message()));
        }
    };
    let permissions: &[&str] = if delegated {
        &["use", "delegate"]
    } else {
        &["use"]
    };
    let checks = provider_checks(&request.provider_resource_id, &human_id, permissions)?;
    let (allowed, revision) = native.check(&checks).await?;
    let target = serde_json::to_string(&(
        "standalone_run_admission",
        &principal_name,
        &request.namespace,
        &request.resource_name,
        &request.resource_uid,
        &request.agent_ref,
        &request.provider_resource_id,
        &request.provider_account,
        &request.model,
    ))
    .map_err(|_| Status::invalid_argument("invalid audit binding"))?;
    if !allowed {
        let context = audit_context(
            Some(&human_id),
            peer,
            &request.operation_id,
            "",
            state.now_ms,
        );
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: "agents.provider.run.create",
                resources,
                target: &target,
                checks: &checks,
                initial_state: state,
                allowed: false,
                revision,
                valid_until: state.now_ms,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "originating principal lacks provider use permission",
        ));
    }
    let ttl_ms = clamp_ttl_ms(
        request.ttl_seconds,
        DEFAULT_RUN_GRANT_TTL_MS,
        MAX_GRANT_TTL_MS,
    );
    let expires_at_ms = state.now_ms + ttl_ms;
    let allowed_agents = store::encode(&vec![request.agent_ref.clone()])?;
    let allowed_models = if request.model.is_empty() {
        store::encode(&Vec::<String>::new())?
    } else {
        store::encode(&vec![request.model.clone()])?
    };
    let allowed_actions = store::encode(&vec!["create", "launch"])?;
    let grant_id_str = if request.dry_run {
        String::new()
    } else {
        let existing = connection
            .query_opt(
                "SELECT id,issuer_human_id,expires_at_ms,revoked,recovery_generation,originating_principal FROM ofz.agent_provider_grants WHERE subject_kind='agent_run' AND namespace=$1 AND resource_uid=$2 AND provider_resource_id=$3 AND provider_account=$4",
                &[
                    &request.namespace,
                    &request.resource_uid,
                    &request.provider_resource_id,
                    &request.provider_account,
                ],
            )
            .await
            .map_err(sql_error)?;
        let grant_id = if let Some(row) = existing {
            if row.get::<_, String>(1) != human_id
                || row.get::<_, String>(5) != principal_name
                || row.get::<_, bool>(3)
                || row.get::<_, i64>(4) as u64 != state.recovery_generation
            {
                return Err(Status::permission_denied(
                    "conflicting or revoked AgentRun provider grant already exists",
                ));
            }
            row.get::<_, Uuid>(0)
        } else {
            let grant_id = Uuid::new_v4();
            connection
                .execute(
                    "INSERT INTO ofz.agent_provider_grants(id,operation_id,subject_kind,namespace,resource_name,resource_uid,issuer_human_id,originating_principal,provider_resource_id,provider_account,allowed_agents,allowed_models,allowed_actions,expires_at_ms,recovery_generation) VALUES($1,$2,'agent_run',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
                    &[
                        &grant_id,
                        &operation_uuid,
                        &request.namespace,
                        &request.resource_name,
                        &request.resource_uid,
                        &human_id,
                        &principal_name,
                        &request.provider_resource_id,
                        &request.provider_account,
                        &allowed_agents,
                        &allowed_models,
                        &allowed_actions,
                        &(expires_at_ms as i64),
                        &(state.recovery_generation as i64),
                    ],
                )
                .await
                .map_err(sql_error)?;
            grant_id
        };
        grant_id.to_string()
    };
    let context = audit_context(
        Some(&human_id),
        peer,
        &request.operation_id,
        &grant_id_str,
        state.now_ms,
    );
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action: "agents.provider.run.create",
            resources,
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed: true,
            revision,
            valid_until: expires_at_ms,
        },
    )
    .await?;
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: grant_id_str,
        lease_id: String::new(),
        issuer_human_id: human_id,
        expires_at_unix_ms: expires_at_ms,
        reason: String::new(),
    })
}

async fn authorize_swarm_action(
    database: &Database,
    native: &Native,
    peer: &str,
    operation_uuid: Uuid,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    let caller = require_role(peer, &["agents.swarm", "agents.controller"])?;
    let is_controller = caller.roles.iter().any(|role| role == "agents.controller");
    let action = request.action.as_str();
    if !matches!(
        action,
        "create" | "add" | "model" | "restart" | "resume" | "delegate" | "board" | "update"
    ) {
        return Err(Status::invalid_argument(
            "unsupported Swarm provider action",
        ));
    }
    if is_controller && !matches!(action, "create" | "restart" | "resume") {
        return Err(Status::permission_denied(
            "controller may only request member run leases for create, restart, or resume",
        ));
    }
    if !valid_token(&request.swarm_uid, 128)
        || !valid_token(&request.swarm_name, 253)
        || !valid_provider_resource_id(&request.provider_resource_id)
        || !valid_token(&request.provider_account, 256)
        || !valid_optional_token(&request.model, 128)
    {
        return Err(Status::invalid_argument(
            "Swarm identity, provider resource and account required",
        ));
    }
    let issues_lease = is_controller;
    if issues_lease
        && (!valid_token(&request.member_name, 64)
            || !valid_token(&request.run_name, 253)
            || !valid_token(&request.run_nonce, 128)
            || !valid_token(&request.agent_ref, 253))
    {
        return Err(Status::invalid_argument(
            "member assignment, run name, run nonce and agentRef required to issue Swarm lease",
        ));
    }
    let checks_scope = matches!(
        action,
        "create" | "add" | "model" | "restart" | "resume" | "delegate"
    );
    if checks_scope && !valid_token(&request.agent_ref, 253) {
        return Err(Status::invalid_argument(
            "agentRef required for provider-scoped Swarm action",
        ));
    }
    let resources = vec![format!(
        "agents.provider/{}#{}",
        request.provider_resource_id, request.provider_account
    )];
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;
    let grant_row = connection
        .query_opt(
            "SELECT id,resource_name,issuer_human_id,originating_principal,allowed_agents,allowed_models,allowed_actions,expires_at_ms,recovery_generation,revoked FROM ofz.agent_provider_grants WHERE subject_kind='swarm' AND namespace=$1 AND resource_uid=$2 AND provider_resource_id=$3 AND provider_account=$4",
            &[
                &request.namespace,
                &request.swarm_uid,
                &request.provider_resource_id,
                &request.provider_account,
            ],
        )
        .await
        .map_err(sql_error)?;
    let Some(grant_row) = grant_row else {
        let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: &format!("agents.provider.swarm.{action}"),
                resources,
                target: &format!("swarm:{}/{}", request.namespace, request.swarm_uid),
                checks: &[],
                initial_state: state,
                allowed: false,
                revision: String::new(),
                valid_until: state.now_ms,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "Swarm has no Ofz provider authorization grant",
        ));
    };
    let grant_id: Uuid = grant_row.get(0);
    let grant_id_str = grant_id.to_string();
    let grant_swarm_name: String = grant_row.get(1);
    let issuer_human_id: String = grant_row.get(2);
    let allowed_agents: Vec<String> = store::decode(grant_row.get(4))?;
    let allowed_models: Vec<String> = store::decode(grant_row.get(5))?;
    let allowed_actions: Vec<String> = store::decode(grant_row.get(6))?;
    let grant_expires: u64 = grant_row.get::<_, i64>(7) as u64;
    let grant_recovery: u64 = grant_row.get::<_, i64>(8) as u64;
    let grant_revoked: bool = grant_row.get(9);
    if grant_swarm_name != request.swarm_name
        || grant_revoked
        || grant_recovery != state.recovery_generation
        || grant_expires <= state.now_ms
        || !allowed_actions.iter().any(|entry| entry == action)
    {
        let context = audit_context(
            Some(&issuer_human_id),
            peer,
            &request.operation_id,
            &grant_id_str,
            state.now_ms,
        );
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: &format!("agents.provider.swarm.{action}"),
                resources,
                target: &format!("swarm:{}/{}", request.namespace, request.swarm_uid),
                checks: &[],
                initial_state: state,
                allowed: false,
                revision: String::new(),
                valid_until: grant_expires,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "Swarm provider grant is revoked, expired, mismatched, or forbids this action",
        ));
    }
    if checks_scope
        && (!allowed_agents
            .iter()
            .any(|agent| agent == &request.agent_ref)
            || !model_permitted(&allowed_models, &request.model))
    {
        let context = audit_context(
            Some(&issuer_human_id),
            peer,
            &request.operation_id,
            &grant_id_str,
            state.now_ms,
        );
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: &format!("agents.provider.swarm.{action}"),
                resources,
                target: &format!(
                    "swarm:{}/{}:agent={}:model={}",
                    request.namespace, request.swarm_uid, request.agent_ref, request.model
                ),
                checks: &[],
                initial_state: state,
                allowed: false,
                revision: String::new(),
                valid_until: grant_expires,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "requested agent or model exceeds Swarm provider grant scope",
        ));
    }

    let mut checks = provider_checks(
        &request.provider_resource_id,
        &issuer_human_id,
        &["use", "delegate"],
    )?;
    let delegated_by: String;

    if !is_controller {
        if request.principal.is_some() {
            let (actor_human_id, actor_principal) =
                match resolve_principal(&connection, request.principal.as_ref()).await {
                    Ok(resolved) => resolved,
                    Err(error) => {
                        let context = audit_context(
                            Some(&issuer_human_id),
                            peer,
                            &request.operation_id,
                            &grant_id_str,
                            state.now_ms,
                        );
                        let decision = record_decision(
                            database,
                            native,
                            DecisionAudit {
                                peer,
                                context: &context,
                                operation_id: &request.operation_id,
                                platform_action: &format!("agents.provider.swarm.{action}"),
                                resources,
                                target: &format!(
                                    "swarm:{}/{}",
                                    request.namespace, request.swarm_uid
                                ),
                                checks: &[],
                                initial_state: state,
                                allowed: false,
                                revision: String::new(),
                                valid_until: grant_expires,
                            },
                        )
                        .await?;
                        return Ok(denied_response(decision, error.message()));
                    }
                };
            if actor_human_id != issuer_human_id {
                // Only the Swarm's originating owner or an explicit provider administrator may manage it.
                checks.push(Check::new(
                    "platform",
                    "lab",
                    "admit",
                    "human",
                    &actor_human_id,
                ));
                checks.push(Check::new(
                    "agents_provider",
                    &request.provider_resource_id,
                    "administer",
                    "human",
                    &actor_human_id,
                ));
            }
            delegated_by = format!("principal:{actor_principal}");
        } else if !request.actor_run_uid.is_empty() && !request.actor_member_name.is_empty() {
            if !valid_token(&request.actor_run_uid, 128)
                || !valid_token(&request.actor_member_name, 64)
            {
                return Err(Status::invalid_argument(
                    "invalid acting Swarm runner identity",
                ));
            }
            // If the acting runner itself holds a protected provider lease for this Swarm, it must still be active.
            let actor_lease = connection
                .query_opt(
                    "SELECT id,swarm_uid,member_name,expires_at_ms,recovery_generation,revoked FROM ofz.agent_provider_leases WHERE lease_kind='swarm_member' AND namespace=$1 AND run_uid=$2 ORDER BY created_at_ms DESC LIMIT 1",
                    &[&request.namespace, &request.actor_run_uid],
                )
                .await
                .map_err(sql_error)?;
            if let Some(lease_row) = actor_lease {
                let stale = lease_row.get::<_, String>(1) != request.swarm_uid
                    || lease_row.get::<_, String>(2) != request.actor_member_name
                    || lease_row.get::<_, bool>(5)
                    || lease_row.get::<_, i64>(4) as u64 != state.recovery_generation
                    || (lease_row.get::<_, i64>(3) as u64) <= state.now_ms;
                if stale {
                    let context = audit_context(
                        Some(&issuer_human_id),
                        peer,
                        &request.operation_id,
                        &grant_id_str,
                        state.now_ms,
                    );
                    let decision = record_decision(
                        database,
                        native,
                        DecisionAudit {
                            peer,
                            context: &context,
                            operation_id: &request.operation_id,
                            platform_action: &format!("agents.provider.swarm.{action}"),
                            resources,
                            target: &format!("swarm:{}/{}", request.namespace, request.swarm_uid),
                            checks: &[],
                            initial_state: state,
                            allowed: false,
                            revision: String::new(),
                            valid_until: grant_expires,
                        },
                    )
                    .await?;
                    return Ok(denied_response(
                        decision,
                        "acting Swarm runner lease is revoked, expired, or mismatched",
                    ));
                }
            }
            delegated_by = format!(
                "member:{}:{}",
                request.actor_member_name, request.actor_run_uid
            );
        } else {
            return Err(Status::unauthenticated(
                "Swarm action requires a verified operator principal or active runner identity",
            ));
        }
    } else {
        delegated_by = if !request.actor_member_name.is_empty() {
            format!("swarm-member:{}", request.actor_member_name)
        } else {
            "swarm-reconciler".into()
        };
    }

    let (allowed, revision) = native.check(&checks).await?;
    let target = serde_json::to_string(&(
        "swarm_action",
        action,
        &delegated_by,
        &request.namespace,
        &request.swarm_uid,
        &request.member_name,
        &request.agent_ref,
        &request.provider_resource_id,
        &request.provider_account,
        &request.model,
    ))
    .map_err(|_| Status::invalid_argument("invalid audit binding"))?;
    if !allowed {
        let context = audit_context(
            Some(&issuer_human_id),
            peer,
            &request.operation_id,
            &grant_id_str,
            state.now_ms,
        );
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: &format!("agents.provider.swarm.{action}"),
                resources,
                target: &target,
                checks: &checks,
                initial_state: state,
                allowed: false,
                revision,
                valid_until: grant_expires,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "current Ofz authority denied Swarm provider action",
        ));
    }

    let mut lease_id_str = String::new();
    let mut effective_expiry = grant_expires;
    if issues_lease {
        let lease_ttl = clamp_ttl_ms(
            request.ttl_seconds,
            DEFAULT_MEMBER_LEASE_TTL_MS,
            MAX_MEMBER_LEASE_TTL_MS,
        );
        effective_expiry = (state.now_ms + lease_ttl).min(grant_expires);
        if !request.dry_run {
            let lease_uuid = Uuid::new_v4();
            connection
                .execute(
                    "INSERT INTO ofz.agent_provider_leases(id,grant_id,operation_id,lease_kind,namespace,swarm_uid,member_name,run_name,run_uid,run_nonce,attempt,agent_ref,provider_resource_id,provider_account,model,action,delegated_by,expires_at_ms,recovery_generation) VALUES($1,$2,$3,'swarm_member',$4,$5,$6,$7,'',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
                    &[
                        &lease_uuid,
                        &grant_id,
                        &operation_uuid,
                        &request.namespace,
                        &request.swarm_uid,
                        &request.member_name,
                        &request.run_name,
                        &request.run_nonce,
                        &(request.attempt as i32),
                        &request.agent_ref,
                        &request.provider_resource_id,
                        &request.provider_account,
                        &request.model,
                        &action,
                        &delegated_by,
                        &(effective_expiry as i64),
                        &(state.recovery_generation as i64),
                    ],
                )
                .await
                .map_err(sql_error)?;
            lease_id_str = lease_uuid.to_string();
        }
    }

    let context = audit_context(
        Some(&issuer_human_id),
        peer,
        &request.operation_id,
        &grant_id_str,
        state.now_ms,
    );
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action: &format!("agents.provider.swarm.{action}"),
            resources,
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed: true,
            revision,
            valid_until: effective_expiry,
        },
    )
    .await?;
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: grant_id_str,
        lease_id: lease_id_str,
        issuer_human_id,
        expires_at_unix_ms: effective_expiry,
        reason: String::new(),
    })
}

async fn authorize_launch_recheck(
    database: &Database,
    native: &Native,
    peer: &str,
    operation_uuid: Uuid,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    require_role(peer, &["agents.controller"])?;
    if !valid_token(&request.run_name, 253)
        || !valid_token(&request.run_uid, 128)
        || !valid_token(&request.agent_ref, 253)
        || !valid_provider_resource_id(&request.provider_resource_id)
        || !valid_token(&request.provider_account, 256)
        || !valid_optional_token(&request.model, 128)
    {
        return Err(Status::invalid_argument(
            "AgentRun identity, agentRef, provider resource and account required for launch recheck",
        ));
    }
    let is_swarm = !request.swarm_uid.is_empty() || !request.lease_id.is_empty();
    let resources = vec![format!(
        "agents.provider/{}#{}",
        request.provider_resource_id, request.provider_account
    )];
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;

    let (grant_id, issuer_human_id, parent_expires, required_permissions, delegated_by): (
        Uuid,
        String,
        u64,
        Vec<&str>,
        String,
    ) = if is_swarm {
        if !valid_token(&request.swarm_uid, 128)
            || !valid_token(&request.member_name, 64)
            || !valid_token(&request.run_nonce, 128)
            || request.lease_id.is_empty()
        {
            return Err(Status::invalid_argument(
                "Swarm launch recheck requires swarm_uid, member_name, run_nonce and lease_id",
            ));
        }
        let lease_uuid = match decision::parse_uuid(&request.lease_id) {
            Ok(id) => id,
            Err(_) => {
                let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
                let decision = record_decision(
                    database,
                    native,
                    DecisionAudit {
                        peer,
                        context: &context,
                        operation_id: &request.operation_id,
                        platform_action: "agents.provider.launch",
                        resources,
                        target: &format!("launch:{}/{}", request.namespace, request.run_uid),
                        checks: &[],
                        initial_state: state,
                        allowed: false,
                        revision: String::new(),
                        valid_until: state.now_ms,
                    },
                )
                .await?;
                return Ok(denied_response(
                    decision,
                    "malformed Swarm provider lease id",
                ));
            }
        };
        let row = connection
            .query_opt(
                "SELECT l.grant_id,l.namespace,l.swarm_uid,l.member_name,l.run_name,l.run_uid,l.run_nonce,l.agent_ref,l.provider_resource_id,l.provider_account,l.model,l.expires_at_ms,l.recovery_generation,l.revoked,g.issuer_human_id,g.expires_at_ms,g.recovery_generation,g.revoked,g.allowed_agents,g.allowed_models FROM ofz.agent_provider_leases l JOIN ofz.agent_provider_grants g ON g.id=l.grant_id WHERE l.id=$1 AND l.lease_kind='swarm_member'",
                &[&lease_uuid],
            )
            .await
            .map_err(sql_error)?;
        let Some(row) = row else {
            let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.launch",
                    resources,
                    target: &format!("launch:{}/{}", request.namespace, request.run_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: state.now_ms,
                },
            )
            .await?;
            return Ok(denied_response(decision, "Swarm member lease not found"));
        };
        let allowed_agents: Vec<String> = store::decode(row.get(18))?;
        let allowed_models: Vec<String> = store::decode(row.get(19))?;
        let lease_expires = row.get::<_, i64>(11) as u64;
        let grant_expires = row.get::<_, i64>(15) as u64;
        let effective = lease_expires.min(grant_expires);
        let valid = row.get::<_, String>(1) == request.namespace
            && row.get::<_, String>(2) == request.swarm_uid
            && row.get::<_, String>(3) == request.member_name
            && row.get::<_, String>(4) == request.run_name
            && row.get::<_, String>(5) == request.run_uid
            && row.get::<_, String>(6) == request.run_nonce
            && row.get::<_, String>(7) == request.agent_ref
            && row.get::<_, String>(8) == request.provider_resource_id
            && row.get::<_, String>(9) == request.provider_account
            && row.get::<_, String>(10) == request.model
            && !row.get::<_, bool>(13)
            && !row.get::<_, bool>(17)
            && row.get::<_, i64>(12) as u64 == state.recovery_generation
            && row.get::<_, i64>(16) as u64 == state.recovery_generation
            && effective > state.now_ms
            && allowed_agents
                .iter()
                .any(|agent| agent == &request.agent_ref)
            && model_permitted(&allowed_models, &request.model);
        if !valid {
            let grant_id: Uuid = row.get(0);
            let issuer: String = row.get(14);
            let context = audit_context(
                Some(&issuer),
                peer,
                &request.operation_id,
                &grant_id.to_string(),
                state.now_ms,
            );
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.launch",
                    resources,
                    target: &format!("launch:{}/{}", request.namespace, request.run_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: effective,
                },
            )
            .await?;
            return Ok(denied_response(
                decision,
                "Swarm member lease is unbound, stale, revoked, or mismatched at launch",
            ));
        }
        (
            row.get(0),
            row.get(14),
            effective,
            vec!["use", "delegate"],
            format!("swarm-lease:{lease_uuid}"),
        )
    } else {
        let row = connection
            .query_opt(
                "SELECT id,resource_name,issuer_human_id,allowed_agents,allowed_models,expires_at_ms,recovery_generation,revoked,originating_principal FROM ofz.agent_provider_grants WHERE subject_kind='agent_run' AND namespace=$1 AND resource_uid=$2 AND provider_resource_id=$3 AND provider_account=$4",
                &[
                    &request.namespace,
                    &request.run_uid,
                    &request.provider_resource_id,
                    &request.provider_account,
                ],
            )
            .await
            .map_err(sql_error)?;
        let Some(row) = row else {
            let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.launch",
                    resources,
                    target: &format!("launch:{}/{}", request.namespace, request.run_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: state.now_ms,
                },
            )
            .await?;
            return Ok(denied_response(
                decision,
                "standalone AgentRun has no Ofz provider authorization grant",
            ));
        };
        let allowed_agents: Vec<String> = store::decode(row.get(3))?;
        let allowed_models: Vec<String> = store::decode(row.get(4))?;
        let grant_expires = row.get::<_, i64>(5) as u64;
        let delegated = row.get::<_, String>(8) == PRIVATE_API;
        let valid = row.get::<_, String>(1) == request.run_name
            && (!delegated || private_ultra_issuer(&connection).await? == row.get::<_, String>(2))
            && !row.get::<_, bool>(7)
            && row.get::<_, i64>(6) as u64 == state.recovery_generation
            && grant_expires > state.now_ms
            && allowed_agents
                .iter()
                .any(|agent| agent == &request.agent_ref)
            && model_permitted(&allowed_models, &request.model);
        if !valid {
            let grant_id: Uuid = row.get(0);
            let issuer: String = row.get(2);
            let context = audit_context(
                Some(&issuer),
                peer,
                &request.operation_id,
                &grant_id.to_string(),
                state.now_ms,
            );
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.launch",
                    resources,
                    target: &format!("launch:{}/{}", request.namespace, request.run_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: grant_expires,
                },
            )
            .await?;
            return Ok(denied_response(
                decision,
                "standalone AgentRun provider grant is stale, revoked, or mismatched at launch",
            ));
        }
        (
            row.get(0),
            row.get(2),
            grant_expires,
            if delegated {
                vec!["use", "delegate"]
            } else {
                vec!["use"]
            },
            "standalone-grant".into(),
        )
    };

    let checks = provider_checks(
        &request.provider_resource_id,
        &issuer_human_id,
        &required_permissions,
    )?;
    let (allowed, revision) = native.check(&checks).await?;
    let grant_id_str = grant_id.to_string();
    let target = serde_json::to_string(&(
        "launch_recheck",
        &request.namespace,
        &request.run_name,
        &request.run_uid,
        &request.swarm_uid,
        &request.member_name,
        &request.agent_ref,
        &request.provider_resource_id,
        &request.provider_account,
        &request.model,
    ))
    .map_err(|_| Status::invalid_argument("invalid launch audit binding"))?;
    if !allowed {
        let context = audit_context(
            Some(&issuer_human_id),
            peer,
            &request.operation_id,
            &grant_id_str,
            state.now_ms,
        );
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: "agents.provider.launch",
                resources,
                target: &target,
                checks: &checks,
                initial_state: state,
                allowed: false,
                revision,
                valid_until: parent_expires,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "originating principal no longer holds current Ofz provider authority at launch",
        ));
    }

    let receipt_expires = (state.now_ms + LAUNCH_RECEIPT_TTL_MS).min(parent_expires);
    let receipt_id_str = if request.dry_run {
        String::new()
    } else {
        let receipt_uuid = Uuid::new_v4();
        connection
            .execute(
                "INSERT INTO ofz.agent_provider_leases(id,grant_id,operation_id,lease_kind,namespace,swarm_uid,member_name,run_name,run_uid,run_nonce,attempt,agent_ref,provider_resource_id,provider_account,model,action,delegated_by,expires_at_ms,recovery_generation,bound_at_ms) VALUES($1,$2,$3,'launch_receipt',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'launch',$15,$16,$17,ofz.now_ms())",
                &[
                    &receipt_uuid,
                    &grant_id,
                    &operation_uuid,
                    &request.namespace,
                    &request.swarm_uid,
                    &request.member_name,
                    &request.run_name,
                    &request.run_uid,
                    &request.run_nonce,
                    &(request.attempt as i32),
                    &request.agent_ref,
                    &request.provider_resource_id,
                    &request.provider_account,
                    &request.model,
                    &delegated_by,
                    &(receipt_expires as i64),
                    &(state.recovery_generation as i64),
                ],
            )
            .await
            .map_err(sql_error)?;
        receipt_uuid.to_string()
    };
    let context = audit_context(
        Some(&issuer_human_id),
        peer,
        &request.operation_id,
        &grant_id_str,
        state.now_ms,
    );
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action: "agents.provider.launch",
            resources,
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed: true,
            revision,
            valid_until: receipt_expires,
        },
    )
    .await?;
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: grant_id_str,
        lease_id: receipt_id_str,
        issuer_human_id,
        expires_at_unix_ms: receipt_expires,
        reason: String::new(),
    })
}

async fn authorize_job_admission(
    database: &Database,
    native: &Native,
    peer: &str,
    _operation_uuid: Uuid,
    state: &State,
    request: proto::AuthorizeAgentProviderRequest,
) -> Result<proto::AuthorizeAgentProviderResponse, Status> {
    require_role(peer, &["agents.admission"])?;
    if !valid_token(&request.run_name, 253)
        || !valid_token(&request.run_uid, 128)
        || !valid_token(&request.agent_ref, 253)
        || !valid_provider_resource_id(&request.provider_resource_id)
        || !valid_token(&request.provider_account, 256)
        || !valid_optional_token(&request.model, 128)
        || request.lease_id.is_empty()
    {
        return Err(Status::invalid_argument(
            "Job admission requires run identity, agentRef, provider, account and launch receipt",
        ));
    }
    let resources = vec![format!(
        "agents.provider/{}#{}",
        request.provider_resource_id, request.provider_account
    )];
    let receipt_uuid = match decision::parse_uuid(&request.lease_id) {
        Ok(id) => id,
        Err(_) => {
            let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
            let decision = record_decision(
                database,
                native,
                DecisionAudit {
                    peer,
                    context: &context,
                    operation_id: &request.operation_id,
                    platform_action: "agents.provider.job.admit",
                    resources,
                    target: &format!("job:{}/{}", request.namespace, request.run_uid),
                    checks: &[],
                    initial_state: state,
                    allowed: false,
                    revision: String::new(),
                    valid_until: state.now_ms,
                },
            )
            .await?;
            return Ok(denied_response(decision, "malformed launch receipt id"));
        }
    };
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider authorization database pool unavailable"))?;
    let row = connection
        .query_opt(
            "SELECT l.grant_id,l.namespace,l.swarm_uid,l.member_name,l.run_name,l.run_uid,l.agent_ref,l.provider_resource_id,l.provider_account,l.model,l.expires_at_ms,l.recovery_generation,l.revoked,g.subject_kind,g.issuer_human_id,g.expires_at_ms,g.recovery_generation,g.revoked FROM ofz.agent_provider_leases l JOIN ofz.agent_provider_grants g ON g.id=l.grant_id WHERE l.id=$1 AND l.lease_kind='launch_receipt'",
            &[&receipt_uuid],
        )
        .await
        .map_err(sql_error)?;
    let Some(row) = row else {
        let context = audit_context(None, peer, &request.operation_id, "", state.now_ms);
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: "agents.provider.job.admit",
                resources,
                target: &format!("job:{}/{}", request.namespace, request.run_uid),
                checks: &[],
                initial_state: state,
                allowed: false,
                revision: String::new(),
                valid_until: state.now_ms,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "unknown or absent launch receipt",
        ));
    };
    let grant_id: Uuid = row.get(0);
    let grant_id_str = grant_id.to_string();
    let subject_kind: String = row.get(13);
    let issuer_human_id: String = row.get(14);
    let receipt_expires = row.get::<_, i64>(10) as u64;
    let grant_expires = row.get::<_, i64>(15) as u64;
    let effective = receipt_expires.min(grant_expires);
    let valid = row.get::<_, String>(1) == request.namespace
        && row.get::<_, String>(2) == request.swarm_uid
        && row.get::<_, String>(3) == request.member_name
        && row.get::<_, String>(4) == request.run_name
        && row.get::<_, String>(5) == request.run_uid
        && row.get::<_, String>(6) == request.agent_ref
        && row.get::<_, String>(7) == request.provider_resource_id
        && row.get::<_, String>(8) == request.provider_account
        && row.get::<_, String>(9) == request.model
        && !row.get::<_, bool>(12)
        && !row.get::<_, bool>(17)
        && row.get::<_, i64>(11) as u64 == state.recovery_generation
        && row.get::<_, i64>(16) as u64 == state.recovery_generation
        && effective > state.now_ms;
    if !valid {
        let context = audit_context(
            Some(&issuer_human_id),
            peer,
            &request.operation_id,
            &grant_id_str,
            state.now_ms,
        );
        let decision = record_decision(
            database,
            native,
            DecisionAudit {
                peer,
                context: &context,
                operation_id: &request.operation_id,
                platform_action: "agents.provider.job.admit",
                resources,
                target: &format!("job:{}/{}", request.namespace, request.run_uid),
                checks: &[],
                initial_state: state,
                allowed: false,
                revision: String::new(),
                valid_until: effective,
            },
        )
        .await?;
        return Ok(denied_response(
            decision,
            "launch receipt is revoked, expired, or does not match Job/AgentRun scope",
        ));
    }
    let permissions: &[&str] = if subject_kind == "swarm" {
        &["use", "delegate"]
    } else {
        &["use"]
    };
    let checks = provider_checks(&request.provider_resource_id, &issuer_human_id, permissions)?;
    let (allowed, revision) = native.check(&checks).await?;
    let target = serde_json::to_string(&(
        "job_admission",
        &request.namespace,
        &request.resource_name,
        &request.run_name,
        &request.run_uid,
        &request.swarm_uid,
        &request.provider_resource_id,
        &request.provider_account,
    ))
    .map_err(|_| Status::invalid_argument("invalid job audit binding"))?;
    let context = audit_context(
        Some(&issuer_human_id),
        peer,
        &request.operation_id,
        &grant_id_str,
        state.now_ms,
    );
    let decision = record_decision(
        database,
        native,
        DecisionAudit {
            peer,
            context: &context,
            operation_id: &request.operation_id,
            platform_action: "agents.provider.job.admit",
            resources,
            target: &target,
            checks: &checks,
            initial_state: state,
            allowed,
            revision,
            valid_until: effective,
        },
    )
    .await?;
    if !allowed {
        return Ok(denied_response(
            decision,
            "originating principal no longer holds Ofz provider authority for Job",
        ));
    }
    Ok(proto::AuthorizeAgentProviderResponse {
        decision: Some(decision),
        grant_id: grant_id_str,
        lease_id: receipt_uuid.to_string(),
        issuer_human_id,
        expires_at_unix_ms: effective,
        reason: String::new(),
    })
}

pub async fn revoke(
    database: &Database,
    native: &Native,
    peer: &str,
    request: proto::RevokeAgentProviderGrantRequest,
) -> Result<proto::RevokeAgentProviderGrantResponse, Status> {
    onboarding::verify(database).await?;
    let _operation_uuid = decision::parse_uuid(&request.operation_id)?;
    let caller = require_role(
        peer,
        &[
            "platform.administration",
            "agents.admission",
            "agents.swarm",
        ],
    )?;
    let state = database.state().await?;
    if state.fenced {
        return Err(Status::unavailable("provider revocation is fenced"));
    }
    let is_admin = caller
        .roles
        .iter()
        .any(|role| role == "platform.administration");
    let is_admission = caller.roles.iter().any(|role| role == "agents.admission");
    let mut connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("provider revocation database pool unavailable"))?;
    let mut actor_human_id: Option<String> = None;
    let mut revision = String::new();
    if is_admin {
        let session = request
            .administrator
            .as_ref()
            .ok_or_else(|| Status::unauthenticated("administrator session required"))?;
        if !caller.allows_origin(&session.origin) {
            return Err(Status::permission_denied(
                "service cannot administer provider revocations from this origin",
            ));
        }
        let (_, _, _) =
            authorization::human_context(database, session, &request.operation_id, false).await?;
        let (allowed, rev) = native
            .check(&[Check::new(
                "platform",
                "lab",
                "manage_targets",
                "human",
                &session.human_id,
            )])
            .await?;
        if !allowed {
            return Err(Status::permission_denied(
                "platform administrator permission required to revoke provider grants",
            ));
        }
        actor_human_id = Some(session.human_id.clone());
        revision = rev;
    } else if !is_admission {
        let (human_id, _) = resolve_principal(&connection, request.principal.as_ref()).await?;
        actor_human_id = Some(human_id);
    }

    let reason = if request.reason.trim().is_empty() {
        "revoked".to_owned()
    } else {
        request.reason.chars().take(256).collect()
    };

    let tx = connection.transaction().await.map_err(sql_error)?;
    let grant_ids: Vec<Uuid> = if !request.grant_id.is_empty() {
        let grant_uuid = decision::parse_uuid(&request.grant_id)?;
        let rows = if let (false, false, Some(human)) = (is_admin, is_admission, &actor_human_id) {
            tx.query(
                "SELECT id FROM ofz.agent_provider_grants WHERE id=$1 AND issuer_human_id=$2",
                &[&grant_uuid, human],
            )
            .await
            .map_err(sql_error)?
        } else {
            tx.query(
                "SELECT id FROM ofz.agent_provider_grants WHERE id=$1",
                &[&grant_uuid],
            )
            .await
            .map_err(sql_error)?
        };
        rows.into_iter().map(|row| row.get(0)).collect()
    } else if !request.resource_uid.is_empty() {
        if !valid_namespace(&request.namespace)
            || !valid_token(&request.resource_uid, 128)
            || !matches!(request.subject_kind.as_str(), "agent_run" | "swarm")
        {
            return Err(Status::invalid_argument(
                "valid subject_kind, namespace and resource_uid required for revocation",
            ));
        }
        let rows = if let (false, false, Some(human)) = (is_admin, is_admission, &actor_human_id) {
            tx.query(
                "SELECT id FROM ofz.agent_provider_grants WHERE subject_kind=$1 AND namespace=$2 AND resource_uid=$3 AND issuer_human_id=$4",
                &[
                    &request.subject_kind,
                    &request.namespace,
                    &request.resource_uid,
                    human,
                ],
            )
            .await
            .map_err(sql_error)?
        } else {
            tx.query(
                "SELECT id FROM ofz.agent_provider_grants WHERE subject_kind=$1 AND namespace=$2 AND resource_uid=$3",
                &[&request.subject_kind, &request.namespace, &request.resource_uid],
            )
            .await
            .map_err(sql_error)?
        };
        rows.into_iter().map(|row| row.get(0)).collect()
    } else {
        return Err(Status::invalid_argument(
            "grant_id or resource_uid required for revocation",
        ));
    };

    let mut revoked_grants = 0u32;
    let mut revoked_leases = 0u32;
    for grant_id in &grant_ids {
        let g = tx
            .execute(
                "UPDATE ofz.agent_provider_grants SET revoked=true, revoked_at_ms=ofz.now_ms(), revoked_reason=$2 WHERE id=$1 AND NOT revoked",
                &[grant_id, &reason],
            )
            .await
            .map_err(sql_error)?;
        revoked_grants = revoked_grants.saturating_add(g as u32);
        let l = tx
            .execute(
                "UPDATE ofz.agent_provider_leases SET revoked=true, revoked_at_ms=ofz.now_ms() WHERE grant_id=$1 AND NOT revoked",
                &[grant_id],
            )
            .await
            .map_err(sql_error)?;
        revoked_leases = revoked_leases.saturating_add(l as u32);
    }
    tx.commit().await.map_err(sql_error)?;

    let context = audit_context(
        actor_human_id.as_deref(),
        peer,
        &request.operation_id,
        &request.grant_id,
        state.now_ms,
    );
    let mut receipt = store::receipt(
        &context,
        peer,
        policy::platform(),
        proto::Action::PolicyCommand,
        true,
        &request.operation_id,
        "revoke agent provider grant",
    );
    receipt.revision = revision.clone();
    receipt.recovery_generation = state.recovery_generation;
    receipt.platform_action = "agents.provider.grant.revoke".into();
    receipt.platform_client = caller.id.clone();
    let target = serde_json::to_string(&(
        "revoke_agent_provider_grant",
        &request.grant_id,
        &request.subject_kind,
        &request.namespace,
        &request.resource_uid,
        revoked_grants,
        revoked_leases,
    ))
    .map_err(|_| Status::invalid_argument("invalid revocation audit binding"))?;
    let recorded = database.audit(&receipt, &target).await?;
    Ok(proto::RevokeAgentProviderGrantResponse {
        decision: Some(proto::PlatformDecision {
            allowed: true,
            revision,
            audit_receipt_id: recorded,
            valid_until_unix_ms: state.now_ms,
            recovery_generation: state.recovery_generation,
        }),
        revoked_grants,
        revoked_leases,
    })
}

pub async fn list_principal_bindings(
    database: &Database,
    native: &Native,
    peer: &str,
    request: proto::ListPrincipalBindingsRequest,
) -> Result<proto::ListPrincipalBindingsResponse, Status> {
    onboarding::verify(database).await?;
    let caller = require_role(peer, &["platform.administration"])?;
    let session = request
        .administrator
        .as_ref()
        .ok_or_else(|| Status::unauthenticated("administrator session required"))?;
    if !caller.allows_origin(&session.origin) {
        return Err(Status::permission_denied(
            "service cannot list principal bindings from this origin",
        ));
    }
    let operation = Uuid::new_v4().to_string();
    let (context, state, _) =
        authorization::human_context(database, session, &operation, false).await?;
    let admin_check = [Check::new(
        "platform",
        "lab",
        "manage_members",
        "human",
        &session.human_id,
    )];
    let (allowed, revision) = native.check(&admin_check).await?;
    if !allowed {
        let mut denied = store::receipt(
            &context,
            peer,
            policy::platform(),
            proto::Action::PolicyRead,
            false,
            &operation,
            "platform administrator required to list principal bindings",
        );
        denied.revision = revision;
        denied.recovery_generation = state.recovery_generation;
        denied.platform_action = "ofz.principal_bindings.list".into();
        denied.platform_client = caller.id.clone();
        database
            .audit(&denied, "ofz.principal_bindings.list")
            .await?;
        return Err(Status::permission_denied(
            "platform administrator required to list principal bindings",
        ));
    }
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("principal binding database pool unavailable"))?;
    let rows = connection
        .query(
            "SELECT issuer_namespace,principal,human_id,enabled,reason,updated_by,updated_at_ms FROM ofz.principal_bindings ORDER BY issuer_namespace,principal LIMIT 512",
            &[],
        )
        .await
        .map_err(sql_error)?;
    let bindings = rows
        .into_iter()
        .map(|row| {
            let updated_at_unix_ms = u64::try_from(row.get::<_, i64>(6))
                .map_err(|_| Status::unavailable("invalid principal binding timestamp"))?;
            Ok(proto::PrincipalBinding {
                issuer_namespace: row.get(0),
                principal: row.get(1),
                human_id: row.get(2),
                enabled: row.get(3),
                reason: row.get(4),
                updated_by: row.get(5),
                updated_at_unix_ms,
            })
        })
        .collect::<Result<Vec<_>, Status>>()?;
    let mut receipt = store::receipt(
        &context,
        peer,
        policy::platform(),
        proto::Action::PolicyRead,
        true,
        &operation,
        "list external principal bindings",
    );
    receipt.revision = revision;
    receipt.recovery_generation = state.recovery_generation;
    receipt.platform_action = "ofz.principal_bindings.list".into();
    receipt.platform_client = caller.id.clone();
    database
        .audit(&receipt, "ofz.principal_bindings.list")
        .await?;
    let (_, current, _) =
        authorization::human_context(database, session, &Uuid::new_v4().to_string(), false).await?;
    if current.version != state.version
        || current.recovery_generation != state.recovery_generation
        || !native.check(&admin_check).await?.0
    {
        return Err(Status::aborted(
            "principal binding authority changed during listing",
        ));
    }
    onboarding::verify(database).await?;
    Ok(proto::ListPrincipalBindingsResponse { bindings })
}

pub async fn put_principal_binding(
    database: &Database,
    native: &Native,
    peer: &str,
    request: proto::PutPrincipalBindingRequest,
) -> Result<proto::PutPrincipalBindingResponse, Status> {
    onboarding::verify(database).await?;
    let _operation_uuid = decision::parse_uuid(&request.operation_id)?;
    let caller = require_role(peer, &["platform.administration"])?;
    let session = request
        .administrator
        .as_ref()
        .ok_or_else(|| Status::unauthenticated("administrator session required"))?;
    if !caller.allows_origin(&session.origin) {
        return Err(Status::permission_denied(
            "service cannot manage principal bindings from this origin",
        ));
    }
    if !matches!(request.issuer_namespace.as_str(), "kubernetes" | "oidc")
        || !valid_token(&request.principal, 256)
        || RESERVED_CONTROL_PLANE_PRINCIPALS.contains(&request.principal.as_str())
        || (request.enabled && is_forbidden_human_principal(&request.principal))
    {
        return Err(Status::invalid_argument(
            "invalid or reserved external principal",
        ));
    }
    let reason = request.reason.trim();
    if reason.len() < 3 || reason.len() > 256 || reason.chars().any(char::is_control) {
        return Err(Status::invalid_argument(
            "bounded single-line audit reason required",
        ));
    }
    proto::Actor {
        identity: Some(proto::actor::Identity::HumanId(request.human_id.clone())),
    }
    .subject()?;
    let (context, state, _) =
        authorization::human_context(database, session, &request.operation_id, true).await?;
    if state.fenced || !state.archive_healthy {
        return Err(Status::unavailable(
            "principal binding administration is fenced",
        ));
    }
    let mut checks = vec![Check::new(
        "platform",
        "lab",
        "manage_members",
        "human",
        &session.human_id,
    )];
    if request.enabled {
        checks.push(Check::new(
            "platform",
            "lab",
            "admit",
            "human",
            &request.human_id,
        ));
    }
    let (allowed, revision) = native.check(&checks).await?;
    if !allowed {
        return Err(Status::permission_denied(
            "platform administrator and admitted target human required for principal binding",
        ));
    }
    let reason = reason.to_owned();
    let connection = database
        .pool
        .get()
        .await
        .map_err(|_| Status::unavailable("principal binding database pool unavailable"))?;
    connection
        .execute(
            "INSERT INTO ofz.principal_bindings(issuer_namespace,principal,human_id,enabled,reason,updated_by,updated_at_ms) VALUES($1,$2,$3,$4,$5,$6,ofz.now_ms()) ON CONFLICT (issuer_namespace,principal) DO UPDATE SET human_id=EXCLUDED.human_id, enabled=EXCLUDED.enabled, reason=EXCLUDED.reason, updated_by=EXCLUDED.updated_by, updated_at_ms=ofz.now_ms()",
            &[
                &request.issuer_namespace,
                &request.principal,
                &request.human_id,
                &request.enabled,
                &reason,
                &session.human_id,
            ],
        )
        .await
        .map_err(sql_error)?;
    let target = serde_json::to_string(&(
        "put_principal_binding",
        &request.issuer_namespace,
        &request.principal,
        &request.human_id,
        request.enabled,
    ))
    .map_err(|_| Status::invalid_argument("invalid principal binding audit"))?;
    let mut receipt = store::receipt(
        &context,
        peer,
        policy::platform(),
        proto::Action::PolicyCommand,
        true,
        &request.operation_id,
        "update external principal binding",
    );
    receipt.revision = revision.clone();
    receipt.recovery_generation = state.recovery_generation;
    receipt.platform_action = "ofz.principal_bindings.put".into();
    receipt.platform_client = caller.id.clone();
    let recorded = database.audit(&receipt, &target).await?;
    Ok(proto::PutPrincipalBindingResponse {
        decision: Some(proto::PlatformDecision {
            allowed: true,
            revision,
            audit_receipt_id: recorded,
            valid_until_unix_ms: state.now_ms,
            recovery_generation: state.recovery_generation,
        }),
    })
}
