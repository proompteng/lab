use crate::connector::{Connector, Normalized, ReconciliationOutcome};
use platform_client::{
    MAX_PROTECTED_RESULT_BYTES, ValidatedRecovery, WriterFence,
    authz::{self, platform_authorization_service_client::PlatformAuthorizationServiceClient},
    is_valid_result_reference,
    relay::{self, relay_service_server::RelayService},
    request, tls, validate_result_recovery, validate_writer_fence,
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Semaphore;
use tonic::{Request, Response, Status, transport::Channel};

#[derive(Clone)]
pub struct Service {
    clients: crate::enrollment::Enrollment,
    connectors: Arc<BTreeMap<String, Box<dyn Connector>>>,
    ofz: PlatformAuthorizationServiceClient<Channel>,
    capacity: Arc<Semaphore>,
}

struct OutcomeRecord<'a> {
    authorization_receipt_id: &'a str,
    reconciliation_authorization_receipt_id: Option<&'a str>,
    request_hash: &'a [u8],
    operation_id: &'a str,
    outcome: &'a str,
    upstream_status: u32,
    result: &'a [u8],
    result_content_type: Option<&'a str>,
    result_retention_seconds: u64,
    store_result_body: bool,
    writer_fence: Option<&'a WriterFence>,
    canonical_input_hash: Option<&'a [u8]>,
}

impl Service {
    pub fn new(
        configuration: authz::GetPlatformConfigurationResponse,
        connectors: Vec<Box<dyn Connector>>,
        channel: Channel,
    ) -> Result<Self, Status> {
        let mut adapters = BTreeMap::new();
        for connector in connectors {
            if adapters
                .insert(connector.id().to_owned(), connector)
                .is_some()
            {
                return Err(Status::invalid_argument("duplicate connector adapter"));
            }
        }
        validate_providers(&adapters, &configuration)?;
        Ok(Self {
            clients: crate::enrollment::Enrollment::new(configuration.relay_clients),
            connectors: Arc::new(adapters),
            ofz: PlatformAuthorizationServiceClient::new(channel)
                .max_encoding_message_size(512 * 1024)
                .max_decoding_message_size(1_048_576),
            capacity: Arc::new(Semaphore::new(64)),
        })
    }
    pub fn peer_authorizer(
        &self,
    ) -> impl Fn(&platform_client::tls::SpiffeIdentity) -> bool + Send + Sync + 'static {
        let clients = self.clients.clone();
        move |peer| clients.permits(&peer.to_string(), None)
    }
    pub async fn refresh_enrollment(&self) {
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            self.ofz
                .clone()
                .get_platform_configuration(request(authz::GetPlatformConfigurationRequest {})),
        )
        .await;
        let clients = match outcome {
            Ok(Ok(response)) => {
                let configuration = response.into_inner();
                if validate_providers(&self.connectors, &configuration).is_ok() {
                    configuration.relay_clients
                } else {
                    Vec::new()
                }
            }
            _ => Vec::new(),
        };
        self.clients.replace(clients);
    }
    fn client(&self, peer: &str, id: &str) -> Result<(), Status> {
        if self.clients.permits(peer, Some(id)) {
            Ok(())
        } else {
            Err(Status::permission_denied(
                "registered Relay client required",
            ))
        }
    }
    async fn check(
        &self,
        check: authz::CheckPlatformAccessRequest,
    ) -> Result<authz::PlatformDecision, Status> {
        let decision = self
            .ofz
            .clone()
            .check_platform_access(request(check))
            .await?
            .into_inner()
            .decision
            .ok_or_else(|| Status::unavailable("platform decision missing"))?;
        validate_decision(decision)
    }
    async fn record_outcome(
        &self,
        record: OutcomeRecord<'_>,
    ) -> Result<authz::RecordPlatformExecutionResponse, Status> {
        let response = self
            .ofz
            .clone()
            .record_platform_execution(request(authz::RecordPlatformExecutionRequest {
                operation_id: record.operation_id.into(),
                authorization_receipt_id: record.authorization_receipt_id.into(),
                request_hash: record.request_hash.to_vec(),
                outcome: record.outcome.into(),
                upstream_status: record.upstream_status,
                result_hash: result_hash(record.outcome, record.result),
                result_content_type: record.result_content_type.unwrap_or_default().into(),
                result_retention_seconds: record.result_retention_seconds,
                result_body: if record.store_result_body {
                    record.result.to_vec()
                } else {
                    Vec::new()
                },
                reconciliation_authorization_receipt_id: record
                    .reconciliation_authorization_receipt_id
                    .unwrap_or_default()
                    .into(),
                writer_fence: record.writer_fence.map(WriterFence::to_proto),
                canonical_input_hash: record
                    .canonical_input_hash
                    .map(|hash| hash.to_vec())
                    .unwrap_or_default(),
            }))
            .await?
            .into_inner();
        if uuid::Uuid::parse_str(&response.audit_receipt_id).is_err() {
            return Err(Status::unavailable(
                "execution outcome was not durably recorded",
            ));
        }
        if !response.result_reference.is_empty()
            && (!is_valid_result_reference(&response.result_reference)
                || response.result_expires_at_unix_ms == 0)
        {
            return Err(Status::unavailable("invalid protected result reference"));
        }
        Ok(response)
    }
    fn client_subject(
        &self,
        peer: &str,
        subject: &authz::PlatformSubject,
        client_service: &str,
        delegation_id: Option<&str>,
    ) -> Result<(), Status> {
        self.client(peer, &subject.client_service)?;
        if matches!(subject.identity.as_ref(), Some(authz::platform_subject::Identity::WorkloadId(identity)) if identity != peer)
        {
            return Err(Status::permission_denied(
                "workload subject must match its attested caller",
            ));
        }
        if client_service != subject.client_service
            || match &subject.identity {
                Some(authz::platform_subject::Identity::Delegation(proof)) => {
                    delegation_id != Some(proof.delegation_id.as_str())
                }
                _ => delegation_id.is_some(),
            }
        {
            return Err(Status::permission_denied(
                "execution subject differs from its signed body",
            ));
        }
        Ok(())
    }
    fn normalize(
        &self,
        payload: &platform_client::ExecutionPayload,
    ) -> Result<(&dyn Connector, Normalized), Status> {
        let connector = self
            .connectors
            .get(&payload.connector_id)
            .ok_or_else(|| Status::not_found("connector not registered"))?;
        let operation = connector
            .operations(None)
            .into_iter()
            .find(|operation| operation.name == payload.operation)
            .ok_or_else(|| Status::unimplemented("connector operation is not onboarded"))?;
        let normalized = connector.normalize(
            &payload.operation,
            &serde_json::to_vec(&payload.arguments)
                .map_err(|_| Status::invalid_argument("invalid connector arguments"))?,
        )?;
        if operation.action != normalized.action
            || normalized.resources.iter().any(|resource| {
                !operation.targets.iter().any(|target| {
                    target.resource.as_ref().is_some_and(|declared| {
                        declared.kind == resource.kind && declared.id == resource.id
                    })
                })
            })
        {
            return Err(Status::internal(
                "adapter target differs from its registered operation",
            ));
        }
        Ok((connector.as_ref(), normalized))
    }
    async fn resolve_bearer(
        &self,
        connector: &dyn Connector,
        check: &authz::CheckPlatformAccessRequest,
    ) -> Result<Option<String>, Status> {
        let Some(provider) = connector.provider() else {
            return Ok(None);
        };
        let credential = self
            .ofz
            .clone()
            .resolve_provider_credential(request(authz::ResolveProviderCredentialRequest {
                profile_id: provider.profile.into(),
                connector_id: connector.id().into(),
                destination: provider.destination.into(),
                authorization: Some(check.clone()),
            }))
            .await?
            .into_inner();
        if credential.access_token.is_empty()
            || credential.access_token.len() > 16_384
            || credential.access_token.chars().any(char::is_control)
            || uuid::Uuid::parse_str(&credential.connection_id).is_err()
        {
            return Err(Status::unavailable("invalid provider credential response"));
        }
        Ok(Some(credential.access_token))
    }
    async fn lookup(
        &self,
        peer: &str,
        input: relay::GetExecutionRequest,
    ) -> Result<relay::GetExecutionResponse, Status> {
        if input.body.len() > platform_client::MAX_RELAY_REQUEST_BYTES {
            return Err(Status::invalid_argument(
                "execution lookup exceeds its byte budget",
            ));
        }
        let lookup: platform_client::ExecutionLookup = serde_json::from_slice(&input.body)
            .map_err(|_| Status::invalid_argument("invalid execution lookup"))?;
        let payload = parse_execution(lookup.execution_body.as_bytes())?;
        let recovery = parse_recovery(&payload)?;
        let effective_fence = validate_lookup_fence(
            recovery.as_ref().and_then(|r| r.writer_fence.as_ref()),
            lookup.writer_fence.as_ref(),
        )?;
        let subject = input
            .subject
            .as_ref()
            .ok_or_else(|| Status::unauthenticated("platform subject required"))?;
        self.client_subject(
            peer,
            subject,
            &payload.client_service,
            lookup.delegation_id.as_deref(),
        )?;
        validate_same_binding(payload.binding.as_ref(), lookup.binding.as_ref())?;
        let (connector, normalized) = self.normalize(&payload)?;
        let wants_reconcile = lookup.reconcile == Some(true);
        let reconcile_spec = if wants_reconcile {
            connector.reconciliation_spec(&payload.operation)
        } else {
            None
        };
        let actor = actor_id(subject);
        let execution_hash = Sha256::digest(lookup.execution_body.as_bytes()).to_vec();
        let lookup_check = authz::CheckPlatformAccessRequest {
            operation_id: payload.operation_id.clone(),
            subject: input.subject.clone(),
            action: normalized.action.clone(),
            resources: normalized.resources.clone(),
            request_hash: Sha256::digest(&input.body).to_vec(),
            binding: lookup.binding.clone(),
            audit_receipt_id: String::new(),
            reconciliation_action: reconcile_spec
                .as_ref()
                .map(|spec| spec.action.clone())
                .unwrap_or_default(),
        };
        let canonical_input_hash = recovery
            .as_ref()
            .map(|r| r.canonical_input_hash.to_vec())
            .unwrap_or_default();
        let response = self
            .ofz
            .clone()
            .get_platform_execution(request(authz::GetPlatformExecutionRequest {
                authorization: Some(lookup_check.clone()),
                execution_request_hash: execution_hash.clone(),
                writer_fence: effective_fence.as_ref().map(WriterFence::to_proto),
                canonical_input_hash: canonical_input_hash.clone(),
            }))
            .await?
            .into_inner();
        let decision = validate_decision(
            response
                .decision
                .ok_or_else(|| Status::unavailable("lookup decision missing"))?,
        )?;
        let mut execution = response
            .execution
            .ok_or_else(|| Status::unavailable("execution snapshot missing"))?;
        validate_execution_snapshot(&execution, &payload.operation_id, &execution_hash)?;

        if execution.outcome == "started"
            && let Some(spec) = reconcile_spec
        {
            let mut revalidate = lookup_check;
            revalidate.audit_receipt_id = decision.audit_receipt_id.clone();
            self.check(revalidate.clone()).await?;
            let mut reconcile_normalized = normalized.clone();
            reconcile_normalized.invocation = Some(crate::connector::Invocation {
                operation_id: uuid::Uuid::new_v4().to_string(),
                client_service: payload.client_service.clone(),
                actor,
                authorization_receipt_id: decision.audit_receipt_id.clone(),
                action: spec.action,
                resources: normalized.resources.clone(),
            });
            let bearer = self.resolve_bearer(connector, &revalidate).await?;
            self.check(revalidate.clone()).await?;
            match connector
                .reconcile(
                    &payload.operation,
                    &payload.operation_id,
                    &reconcile_normalized,
                    bearer.as_deref(),
                )
                .await
            {
                Ok(ReconciliationOutcome::Unconfirmed) | Err(_) => {}
                Ok(ReconciliationOutcome::ConfirmedFailed { upstream_status }) => {
                    self.check(revalidate.clone()).await?;
                    let recorded = self
                        .record_outcome(OutcomeRecord {
                            authorization_receipt_id: &execution.authorization_receipt_id,
                            reconciliation_authorization_receipt_id: Some(
                                &decision.audit_receipt_id,
                            ),
                            request_hash: &execution_hash,
                            operation_id: &payload.operation_id,
                            outcome: "failed",
                            upstream_status,
                            result: &[],
                            result_content_type: None,
                            result_retention_seconds: 0,
                            store_result_body: false,
                            writer_fence: effective_fence.as_ref(),
                            canonical_input_hash: (!canonical_input_hash.is_empty())
                                .then_some(canonical_input_hash.as_slice()),
                        })
                        .await?;
                    self.check(revalidate).await?;
                    execution.outcome = "failed".into();
                    execution.execution_receipt_id = recorded.audit_receipt_id;
                    execution.upstream_status = upstream_status;
                    execution.result_hash.clear();
                    execution.result_reference.clear();
                    execution.result_content_type.clear();
                    execution.result_byte_length = 0;
                    execution.result_expires_at_unix_ms = 0;
                    execution.result_available = false;
                    execution.updated_at_unix_ms = now_ms()?;
                }
                Ok(ReconciliationOutcome::ConfirmedSucceeded(output)) => {
                    if let Err(error) = self.check(revalidate.clone()).await {
                        let _ = self
                            .record_outcome(OutcomeRecord {
                                authorization_receipt_id: &execution.authorization_receipt_id,
                                reconciliation_authorization_receipt_id: Some(
                                    &decision.audit_receipt_id,
                                ),
                                request_hash: &execution_hash,
                                operation_id: &payload.operation_id,
                                outcome: "withheld",
                                upstream_status: output.upstream_status,
                                result: &output.bytes,
                                result_content_type: None,
                                result_retention_seconds: 0,
                                store_result_body: false,
                                writer_fence: effective_fence.as_ref(),
                                canonical_input_hash: (!canonical_input_hash.is_empty())
                                    .then_some(canonical_input_hash.as_slice()),
                            })
                            .await;
                        return Err(error);
                    }
                    let retention = resolve_retention(
                        connector,
                        &payload.operation,
                        recovery.as_ref(),
                        output.bytes.len(),
                    )?;
                    let recorded = self
                        .record_outcome(OutcomeRecord {
                            authorization_receipt_id: &execution.authorization_receipt_id,
                            reconciliation_authorization_receipt_id: Some(
                                &decision.audit_receipt_id,
                            ),
                            request_hash: &execution_hash,
                            operation_id: &payload.operation_id,
                            outcome: "succeeded",
                            upstream_status: output.upstream_status,
                            result: &output.bytes,
                            result_content_type: retention
                                .is_some()
                                .then_some(output.content_type.as_str()),
                            result_retention_seconds: retention.unwrap_or(0),
                            store_result_body: retention.is_some(),
                            writer_fence: effective_fence.as_ref(),
                            canonical_input_hash: (!canonical_input_hash.is_empty())
                                .then_some(canonical_input_hash.as_slice()),
                        })
                        .await?;
                    if let Err(error) = self.check(revalidate).await {
                        self.record_outcome(OutcomeRecord {
                            authorization_receipt_id: &execution.authorization_receipt_id,
                            reconciliation_authorization_receipt_id: Some(
                                &decision.audit_receipt_id,
                            ),
                            request_hash: &execution_hash,
                            operation_id: &payload.operation_id,
                            outcome: "withheld",
                            upstream_status: output.upstream_status,
                            result: &output.bytes,
                            result_content_type: None,
                            result_retention_seconds: 0,
                            store_result_body: false,
                            writer_fence: effective_fence.as_ref(),
                            canonical_input_hash: (!canonical_input_hash.is_empty())
                                .then_some(canonical_input_hash.as_slice()),
                        })
                        .await?;
                        return Err(error);
                    }
                    let digest = result_hash("succeeded", &output.bytes);
                    let retained = !recorded.result_reference.is_empty();
                    execution.outcome = "succeeded".into();
                    execution.execution_receipt_id = recorded.audit_receipt_id;
                    execution.upstream_status = output.upstream_status;
                    execution.result_hash = digest;
                    execution.result_reference = recorded.result_reference;
                    execution.result_content_type = if retained {
                        output.content_type
                    } else {
                        String::new()
                    };
                    execution.result_byte_length = if retained {
                        output.bytes.len() as u64
                    } else {
                        0
                    };
                    execution.result_expires_at_unix_ms = recorded.result_expires_at_unix_ms;
                    execution.result_available = retained;
                    execution.updated_at_unix_ms = now_ms()?;
                }
            }
        }

        Ok(relay::GetExecutionResponse {
            execution: Some(execution),
            lookup_receipt_id: decision.audit_receipt_id,
        })
    }
    async fn lookup_result(
        &self,
        peer: &str,
        input: relay::GetExecutionResultRequest,
    ) -> Result<relay::GetExecutionResultResponse, Status> {
        if input.body.len() > platform_client::MAX_RELAY_REQUEST_BYTES {
            return Err(Status::invalid_argument(
                "execution result lookup exceeds its byte budget",
            ));
        }
        let lookup: platform_client::ExecutionResultLookup = serde_json::from_slice(&input.body)
            .map_err(|_| Status::invalid_argument("invalid execution result lookup"))?;
        if !is_valid_result_reference(&lookup.result_reference) {
            return Err(Status::invalid_argument("invalid opaque result reference"));
        }
        let payload = parse_execution(lookup.execution_body.as_bytes())?;
        let recovery = parse_recovery(&payload)?;
        let effective_fence = validate_lookup_fence(
            recovery.as_ref().and_then(|r| r.writer_fence.as_ref()),
            lookup.writer_fence.as_ref(),
        )?;
        let subject = input
            .subject
            .as_ref()
            .ok_or_else(|| Status::unauthenticated("platform subject required"))?;
        self.client_subject(
            peer,
            subject,
            &payload.client_service,
            lookup.delegation_id.as_deref(),
        )?;
        validate_same_binding(payload.binding.as_ref(), lookup.binding.as_ref())?;
        let (connector, normalized) = self.normalize(&payload)?;
        if connector.result_recovery(&payload.operation).is_none() {
            return Err(Status::failed_precondition(
                "protected result recovery is not enabled for this operation",
            ));
        }
        let execution_hash = Sha256::digest(lookup.execution_body.as_bytes()).to_vec();
        let canonical_input_hash = recovery
            .as_ref()
            .map(|r| r.canonical_input_hash.to_vec())
            .unwrap_or_default();
        let response = self
            .ofz
            .clone()
            .get_platform_execution_result(request(authz::GetPlatformExecutionResultRequest {
                authorization: Some(authz::CheckPlatformAccessRequest {
                    operation_id: payload.operation_id.clone(),
                    subject: input.subject,
                    action: normalized.action,
                    resources: normalized.resources,
                    request_hash: Sha256::digest(&input.body).to_vec(),
                    binding: lookup.binding,
                    audit_receipt_id: String::new(),
                    reconciliation_action: String::new(),
                }),
                execution_request_hash: execution_hash.clone(),
                result_reference: lookup.result_reference.clone(),
                writer_fence: effective_fence.as_ref().map(WriterFence::to_proto),
                canonical_input_hash,
            }))
            .await?
            .into_inner();
        let decision = validate_decision(
            response
                .decision
                .ok_or_else(|| Status::unavailable("result lookup decision missing"))?,
        )?;
        let execution = response
            .execution
            .ok_or_else(|| Status::unavailable("execution snapshot missing"))?;
        validate_execution_snapshot(&execution, &payload.operation_id, &execution_hash)?;
        if execution.outcome != "succeeded"
            || !execution.result_available
            || execution.result_reference != lookup.result_reference
            || response.result.len() > MAX_PROTECTED_RESULT_BYTES
            || Sha256::digest(&response.result).as_slice() != execution.result_hash.as_slice()
        {
            return Err(Status::data_loss(
                "protected result failed integrity verification",
            ));
        }
        Ok(relay::GetExecutionResultResponse {
            operation_id: execution.operation_id,
            result_reference: execution.result_reference,
            result: response.result,
            content_type: response.content_type,
            result_hash: execution.result_hash,
            authorization_receipt_id: execution.authorization_receipt_id,
            execution_receipt_id: execution.execution_receipt_id,
            lookup_receipt_id: decision.audit_receipt_id,
            expires_at_unix_ms: execution.result_expires_at_unix_ms,
        })
    }
    async fn invoke(
        &self,
        peer: &str,
        input: relay::ExecuteRequest,
    ) -> Result<relay::ExecuteResponse, Status> {
        let payload = parse_execution(&input.body)?;
        let recovery = parse_recovery(&payload)?;
        let subject = input
            .subject
            .as_ref()
            .ok_or_else(|| Status::unauthenticated("platform subject required"))?;
        self.client_subject(
            peer,
            subject,
            &payload.client_service,
            payload.delegation_id.as_deref(),
        )?;
        let (connector, mut normalized) = self.normalize(&payload)?;
        let retention_policy = if recovery.as_ref().is_some_and(|r| r.retain_result) {
            let policy = connector
                .result_recovery(&payload.operation)
                .ok_or_else(|| {
                    Status::failed_precondition(
                        "protected result recovery is not enabled for this operation",
                    )
                })?;
            let seconds = recovery
                .as_ref()
                .and_then(|r| r.retention_seconds)
                .unwrap_or(policy.retention_seconds);
            if seconds == 0 || seconds > policy.retention_seconds {
                return Err(Status::invalid_argument(
                    "requested result retention exceeds operation policy",
                ));
            }
            Some((policy, seconds))
        } else {
            None
        };
        let read_only = connector
            .operations(None)
            .iter()
            .find(|operation| operation.name == payload.operation)
            .is_some_and(|operation| operation.read_only);
        let actor = actor_id(subject);
        let hash = Sha256::digest(&input.body).to_vec();
        let writer_fence = recovery.as_ref().and_then(|r| r.writer_fence.as_ref());
        let canonical_input_hash = recovery.as_ref().map(|r| r.canonical_input_hash.as_slice());
        let mut check = authz::CheckPlatformAccessRequest {
            operation_id: payload.operation_id.clone(),
            subject: input.subject,
            action: normalized.action.clone(),
            resources: normalized.resources.clone(),
            request_hash: hash.clone(),
            binding: payload.binding,
            audit_receipt_id: String::new(),
            reconciliation_action: String::new(),
        };
        let decision = self.check(check.clone()).await?;
        check.audit_receipt_id = decision.audit_receipt_id;
        // Pass requested retention on started so Ofz verifies storage readiness before claiming
        // exclusive execution or dispatching to the upstream provider.
        self.record_outcome(OutcomeRecord {
            authorization_receipt_id: &check.audit_receipt_id,
            reconciliation_authorization_receipt_id: None,
            request_hash: &hash,
            operation_id: &payload.operation_id,
            outcome: "started",
            upstream_status: 0,
            result: &[],
            result_content_type: None,
            result_retention_seconds: retention_policy.map(|(_, seconds)| seconds).unwrap_or(0),
            store_result_body: false,
            writer_fence,
            canonical_input_hash,
        })
        .await?;
        normalized.invocation = Some(crate::connector::Invocation {
            operation_id: payload.operation_id.clone(),
            client_service: payload.client_service.clone(),
            actor,
            authorization_receipt_id: check.audit_receipt_id.clone(),
            action: normalized.action.clone(),
            resources: normalized.resources.clone(),
        });
        let invocation: Result<_, crate::connector::Failure> = async {
            let bearer = self
                .resolve_bearer(connector, &check)
                .await
                .map_err(crate::connector::Failure::from)?;
            self.check(check.clone())
                .await
                .map_err(crate::connector::Failure::from)?;
            connector.execute(&normalized, bearer.as_deref()).await
        }
        .await;
        let output = match invocation {
            Ok(output) => output,
            Err(error) => {
                // A missing mutation reply cannot establish that the provider did not accept it.
                if !read_only {
                    return Err(error.status);
                }
                self.record_outcome(OutcomeRecord {
                    authorization_receipt_id: &check.audit_receipt_id,
                    reconciliation_authorization_receipt_id: None,
                    request_hash: &hash,
                    operation_id: &payload.operation_id,
                    outcome: "failed",
                    upstream_status: error.upstream_status,
                    result: &[],
                    result_content_type: None,
                    result_retention_seconds: 0,
                    store_result_body: false,
                    writer_fence,
                    canonical_input_hash,
                })
                .await?;
                return Err(error.status);
            }
        };
        if let Err(error) = self.check(check.clone()).await {
            self.record_outcome(OutcomeRecord {
                authorization_receipt_id: &check.audit_receipt_id,
                reconciliation_authorization_receipt_id: None,
                request_hash: &hash,
                operation_id: &payload.operation_id,
                outcome: "withheld",
                upstream_status: output.upstream_status,
                result: &output.bytes,
                result_content_type: None,
                result_retention_seconds: 0,
                store_result_body: false,
                writer_fence,
                canonical_input_hash,
            })
            .await?;
            return Err(error);
        }
        let reference_only = recovery.as_ref().is_some_and(|r| r.reference_only);
        let retain_seconds = retention_policy
            .filter(|(policy, _)| output.bytes.len() <= policy.max_result_bytes)
            .map(|(_, seconds)| seconds);
        let exceeded_retention_budget = retention_policy.is_some() && retain_seconds.is_none();
        let recorded = match self
            .record_outcome(OutcomeRecord {
                authorization_receipt_id: &check.audit_receipt_id,
                reconciliation_authorization_receipt_id: None,
                request_hash: &hash,
                operation_id: &payload.operation_id,
                outcome: "succeeded",
                upstream_status: output.upstream_status,
                result: &output.bytes,
                result_content_type: retain_seconds
                    .is_some()
                    .then_some(output.content_type.as_str()),
                result_retention_seconds: retain_seconds.unwrap_or(0),
                store_result_body: retain_seconds.is_some(),
                writer_fence,
                canonical_input_hash,
            })
            .await
        {
            Ok(recorded) => recorded,
            Err(error)
                if retain_seconds.is_some() && error.code() == tonic::Code::ResourceExhausted =>
            {
                // Record accurate succeeded accounting without body when storage quota is full.
                let _ = self
                    .record_outcome(OutcomeRecord {
                        authorization_receipt_id: &check.audit_receipt_id,
                        reconciliation_authorization_receipt_id: None,
                        request_hash: &hash,
                        operation_id: &payload.operation_id,
                        outcome: "succeeded",
                        upstream_status: output.upstream_status,
                        result: &output.bytes,
                        result_content_type: None,
                        result_retention_seconds: 0,
                        store_result_body: false,
                        writer_fence,
                        canonical_input_hash,
                    })
                    .await?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };
        if let Err(error) = self.check(check.clone()).await {
            self.record_outcome(OutcomeRecord {
                authorization_receipt_id: &check.audit_receipt_id,
                reconciliation_authorization_receipt_id: None,
                request_hash: &hash,
                operation_id: &payload.operation_id,
                outcome: "withheld",
                upstream_status: output.upstream_status,
                result: &output.bytes,
                result_content_type: None,
                result_retention_seconds: 0,
                store_result_body: false,
                writer_fence,
                canonical_input_hash,
            })
            .await?;
            return Err(error);
        }
        if exceeded_retention_budget && reference_only {
            return Err(Status::resource_exhausted(
                "result exceeds protected result reference byte budget",
            ));
        }
        let digest = result_hash("succeeded", &output.bytes);
        Ok(relay::ExecuteResponse {
            operation_id: payload.operation_id,
            result: if reference_only {
                Vec::new()
            } else {
                output.bytes
            },
            content_type: output.content_type,
            authorization_receipt_id: check.audit_receipt_id,
            execution_receipt_id: recorded.audit_receipt_id,
            result_reference: recorded.result_reference,
            result_hash: digest,
            result_expires_at_unix_ms: recorded.result_expires_at_unix_ms,
        })
    }
}

fn actor_id(subject: &authz::PlatformSubject) -> String {
    match subject.identity.as_ref().expect("validated subject") {
        authz::platform_subject::Identity::WorkloadId(id) => format!("workload:{id}"),
        authz::platform_subject::Identity::Human(human) => format!("human:{}", human.human_id),
        authz::platform_subject::Identity::Delegation(proof) => {
            format!("delegation:{}", proof.delegation_id)
        }
    }
}

fn parse_recovery(
    payload: &platform_client::ExecutionPayload,
) -> Result<Option<ValidatedRecovery>, Status> {
    validate_result_recovery(payload).map_err(|error| Status::invalid_argument(error.to_string()))
}

fn validate_same_binding(
    original: Option<&authz::PlatformBinding>,
    current: Option<&authz::PlatformBinding>,
) -> Result<(), Status> {
    let same_binding = match (original, current) {
        (None, None) => true,
        (Some(original), Some(current)) => {
            original.service == current.service && original.id == current.id
        }
        _ => false,
    };
    if !same_binding {
        return Err(Status::permission_denied(
            "execution lookup binding changed",
        ));
    }
    Ok(())
}

fn validate_lookup_fence(
    original: Option<&WriterFence>,
    lookup: Option<&WriterFence>,
) -> Result<Option<WriterFence>, Status> {
    match (original, lookup) {
        (None, None) => Ok(None),
        (Some(original), Some(current)) => {
            validate_writer_fence(current)
                .map_err(|error| Status::invalid_argument(error.to_string()))?;
            if original.workspace_uid != current.workspace_uid {
                return Err(Status::permission_denied(
                    "execution lookup writer workspace changed",
                ));
            }
            if current.attempt_generation < original.attempt_generation {
                return Err(Status::failed_precondition(
                    "stale writer attempt generation",
                ));
            }
            Ok(Some(current.clone()))
        }
        _ => Err(Status::permission_denied(
            "execution lookup writer fence mismatch",
        )),
    }
}

fn resolve_retention(
    connector: &dyn Connector,
    operation: &str,
    recovery: Option<&ValidatedRecovery>,
    byte_len: usize,
) -> Result<Option<u64>, Status> {
    let Some(recovery) = recovery.filter(|r| r.retain_result) else {
        return Ok(None);
    };
    let Some(policy) = connector.result_recovery(operation) else {
        return Ok(None);
    };
    let seconds = recovery
        .retention_seconds
        .unwrap_or(policy.retention_seconds);
    if seconds == 0 || seconds > policy.retention_seconds {
        return Err(Status::invalid_argument(
            "requested result retention exceeds operation policy",
        ));
    }
    if byte_len > policy.max_result_bytes {
        return Ok(None);
    }
    Ok(Some(seconds))
}

fn validate_execution_snapshot(
    execution: &authz::PlatformExecution,
    operation_id: &str,
    execution_hash: &[u8],
) -> Result<(), Status> {
    let valid_ref_fields = if execution.result_available {
        execution.outcome == "succeeded"
            && is_valid_result_reference(&execution.result_reference)
            && !execution.result_content_type.is_empty()
            && execution.result_byte_length <= MAX_PROTECTED_RESULT_BYTES as u64
            && execution.result_expires_at_unix_ms > 0
    } else {
        execution.result_reference.is_empty()
    };
    if execution.operation_id != operation_id
        || execution.request_hash != execution_hash
        || !matches!(
            execution.outcome.as_str(),
            "started" | "succeeded" | "failed" | "withheld"
        )
        || uuid::Uuid::parse_str(&execution.authorization_receipt_id).is_err()
        || uuid::Uuid::parse_str(&execution.execution_receipt_id).is_err()
        || execution.upstream_status > 599
        || execution.updated_at_unix_ms == 0
        || (!execution.result_hash.is_empty() && execution.result_hash.len() != 32)
        || (matches!(execution.outcome.as_str(), "succeeded" | "withheld")
            && execution.result_hash.len() != 32)
        || !valid_ref_fields
    {
        return Err(Status::unavailable("invalid execution snapshot"));
    }
    Ok(())
}

fn validate_providers(
    connectors: &BTreeMap<String, Box<dyn Connector>>,
    configuration: &authz::GetPlatformConfigurationResponse,
) -> Result<(), Status> {
    for connector in connectors.values() {
        if let Some(provider) = connector.provider()
            && !configuration.provider_profiles.iter().any(|profile| {
                profile.id == provider.profile
                    && profile.connector_id == connector.id()
                    && profile.destination == provider.destination
            })
        {
            return Err(Status::failed_precondition(
                "connector OAuth profile does not match its Ofz registration",
            ));
        }
    }
    Ok(())
}

fn parse_execution(body: &[u8]) -> Result<platform_client::ExecutionPayload, Status> {
    if body.len() > platform_client::MAX_EXECUTION_BODY_BYTES {
        return Err(Status::invalid_argument(
            "execution body exceeds its byte budget",
        ));
    }
    let payload: platform_client::ExecutionPayload = serde_json::from_slice(body)
        .map_err(|_| Status::invalid_argument("invalid platform execution payload"))?;
    if uuid::Uuid::parse_str(&payload.operation_id).is_err() {
        return Err(Status::invalid_argument(
            "execution operation UUID required",
        ));
    }
    Ok(payload)
}
fn validate_decision(decision: authz::PlatformDecision) -> Result<authz::PlatformDecision, Status> {
    let now = now_ms()?;
    if !decision.allowed {
        return Err(Status::permission_denied(
            "Ofz denied this connector operation",
        ));
    }
    if decision.revision.is_empty()
        || uuid::Uuid::parse_str(&decision.audit_receipt_id).is_err()
        || decision.recovery_generation == 0
        || decision.valid_until_unix_ms <= now
        || decision.valid_until_unix_ms > now + 2000
    {
        return Err(Status::unavailable(
            "invalid or expired platform authorization",
        ));
    }
    Ok(decision)
}
fn now_ms() -> Result<u64, Status> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Status::unavailable("system clock unavailable"))?
        .as_millis() as u64)
}
#[tonic::async_trait]
impl RelayService for Service {
    async fn get_execution(
        &self,
        input: Request<relay::GetExecutionRequest>,
    ) -> Result<Response<relay::GetExecutionResponse>, Status> {
        let peer = tls::peer(&input)?;
        let _permit = self
            .capacity
            .try_acquire()
            .map_err(|_| Status::resource_exhausted("Relay is busy"))?;
        tokio::time::timeout(
            Duration::from_secs(30),
            self.lookup(&peer, input.into_inner()),
        )
        .await
        .map_err(|_| Status::deadline_exceeded("Relay lookup deadline"))?
        .map(Response::new)
    }
    async fn get_execution_result(
        &self,
        input: Request<relay::GetExecutionResultRequest>,
    ) -> Result<Response<relay::GetExecutionResultResponse>, Status> {
        let peer = tls::peer(&input)?;
        let _permit = self
            .capacity
            .try_acquire()
            .map_err(|_| Status::resource_exhausted("Relay is busy"))?;
        tokio::time::timeout(
            Duration::from_secs(30),
            self.lookup_result(&peer, input.into_inner()),
        )
        .await
        .map_err(|_| Status::deadline_exceeded("Relay result lookup deadline"))?
        .map(Response::new)
    }
    async fn list_operations(
        &self,
        input: Request<relay::ListOperationsRequest>,
    ) -> Result<Response<relay::ListOperationsResponse>, Status> {
        let peer = tls::peer(&input)?;
        let subject = input
            .into_inner()
            .subject
            .ok_or_else(|| Status::unauthenticated("discovery subject required"))?;
        self.client_subject(&peer, &subject, &subject.client_service, None)?;
        let _permit = self
            .capacity
            .try_acquire()
            .map_err(|_| Status::resource_exhausted("Relay is busy"))?;
        let access = self
            .ofz
            .clone()
            .discover_platform_access(request(authz::DiscoverPlatformAccessRequest {
                subject: Some(subject),
            }))
            .await?
            .into_inner();
        let operations = self
            .connectors
            .values()
            .flat_map(|connector| connector.operations(Some(&access.scopes)))
            .collect();
        Ok(Response::new(relay::ListOperationsResponse { operations }))
    }
    async fn execute(
        &self,
        input: Request<relay::ExecuteRequest>,
    ) -> Result<Response<relay::ExecuteResponse>, Status> {
        let peer = tls::peer(&input)?;
        let _permit = self
            .capacity
            .try_acquire()
            .map_err(|_| Status::resource_exhausted("Relay is busy"))?;
        tokio::time::timeout(
            Duration::from_secs(30),
            self.invoke(&peer, input.into_inner()),
        )
        .await
        .map_err(|_| Status::deadline_exceeded("Relay execution deadline"))?
        .map(Response::new)
    }
}

fn result_hash(outcome: &str, result: &[u8]) -> Vec<u8> {
    if result.is_empty() && !matches!(outcome, "succeeded" | "withheld") {
        Vec::new()
    } else {
        Sha256::digest(result).to_vec()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completed_empty_results_retain_a_digest_for_receipt_lookup() {
        for outcome in ["succeeded", "withheld"] {
            assert_eq!(result_hash(outcome, b""), Sha256::digest(b"").to_vec());
        }
        assert!(result_hash("failed", b"").is_empty());
    }

    #[tokio::test]
    async fn workloads_cannot_assert_another_identity_in_the_same_service() {
        let first = "spiffe://proompteng.ai/ns/example/sa/first";
        let second = "spiffe://proompteng.ai/ns/example/sa/second";
        let service = Service::new(
            authz::GetPlatformConfigurationResponse {
                relay_clients: vec![authz::RegisteredRelayClient {
                    id: "example".into(),
                    identities: vec![first.into(), second.into()],
                    display_name: "Example".into(),
                }],
                ..Default::default()
            },
            Vec::new(),
            tonic::transport::Endpoint::from_static("http://localhost:1").connect_lazy(),
        )
        .unwrap();
        let payload = platform_client::ExecutionPayload {
            operation_id: uuid::Uuid::new_v4().to_string(),
            client_service: "example".into(),
            connector_id: "fixture".into(),
            operation: "status".into(),
            arguments: serde_json::json!({}),
            binding: None,
            delegation_id: None,
            result_recovery: None,
        };
        let input = relay::ExecuteRequest {
            subject: Some(authz::PlatformSubject {
                client_service: "example".into(),
                identity: Some(authz::platform_subject::Identity::WorkloadId(second.into())),
            }),
            body: serde_json::to_vec(&payload).unwrap(),
        };
        let mut discovery = request(relay::ListOperationsRequest {
            subject: input.subject.clone(),
        });
        discovery.extensions_mut().insert(tls::Peer(first.into()));
        assert_eq!(
            service.list_operations(discovery).await.unwrap_err().code(),
            tonic::Code::PermissionDenied
        );
        let lookup = relay::GetExecutionRequest {
            subject: input.subject.clone(),
            body: serde_json::to_vec(&platform_client::ExecutionLookup {
                execution_body: String::from_utf8(input.body.clone()).unwrap(),
                binding: None,
                delegation_id: None,
                reconcile: None,
                writer_fence: None,
            })
            .unwrap(),
        };
        assert_eq!(
            service
                .lookup(first, lookup.clone())
                .await
                .unwrap_err()
                .code(),
            tonic::Code::PermissionDenied
        );
        assert_eq!(
            service
                .lookup(second, lookup.clone())
                .await
                .unwrap_err()
                .code(),
            tonic::Code::NotFound
        );
        assert_eq!(
            service
                .invoke(
                    second,
                    relay::ExecuteRequest {
                        subject: lookup.subject.clone(),
                        body: lookup.body.clone(),
                    }
                )
                .await
                .unwrap_err()
                .code(),
            tonic::Code::InvalidArgument
        );
        assert_eq!(
            service
                .lookup(
                    second,
                    relay::GetExecutionRequest {
                        subject: input.subject.clone(),
                        body: input.body.clone(),
                    }
                )
                .await
                .unwrap_err()
                .code(),
            tonic::Code::InvalidArgument
        );
        assert_eq!(
            service
                .lookup_result(
                    second,
                    relay::GetExecutionResultRequest {
                        subject: input.subject.clone(),
                        body: lookup.body,
                    }
                )
                .await
                .unwrap_err()
                .code(),
            tonic::Code::InvalidArgument
        );
        assert_eq!(
            service
                .invoke(first, input.clone())
                .await
                .unwrap_err()
                .code(),
            tonic::Code::PermissionDenied
        );
        assert_eq!(
            service.invoke(second, input).await.unwrap_err().code(),
            tonic::Code::NotFound
        );
    }
}
