use super::{
    agent_providers, authorization, connections, executions,
    mutations::{self, Command},
    onboarding,
};
use crate::{
    control_integration::{acknowledge_fixture_archive, setup},
    native::{Relationship, Update},
    policy, proto as p,
};
use platform_client::{ExecutionLookup, ExecutionPayload, authz as sdk, relay as wire};
use sha2::{Digest, Sha256};
use tonic::{Code, Request};
use uuid::Uuid;
const ADMIN: &str = "spiffe://proompteng.ai/ns/proompteng/sa/platform-admin";
const RELAY: &str = "spiffe://proompteng.ai/ns/relay/sa/relay";
const OPENCODE: &str = "spiffe://proompteng.ai/ns/opencode/sa/opencode";
const FIXTURE_FIRST: &str = "spiffe://proompteng.ai/ns/fixture/sa/first";
const FIXTURE_SECOND: &str = "spiffe://proompteng.ai/ns/fixture/sa/second";

struct UncertainMutation {
    operation: relay::registered::RegisteredOperation,
    calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
}
#[tonic::async_trait]
impl relay::connector::Connector for UncertainMutation {
    fn id(&self) -> &str {
        "fixture-mutation"
    }
    fn provider(&self) -> Option<relay::credentials::Provider<'_>> {
        None
    }
    fn operations(
        &self,
        access: Option<&[sdk::PlatformConnectionScope]>,
    ) -> Vec<wire::ConnectorOperation> {
        self.operation
            .discovery(self.id(), access)
            .into_iter()
            .collect()
    }
    fn normalize(
        &self,
        _name: &str,
        arguments: &[u8],
    ) -> Result<relay::connector::Normalized, tonic::Status> {
        self.operation.normalize(arguments)
    }
    async fn execute(
        &self,
        request: &relay::connector::Normalized,
        _bearer: Option<&str>,
    ) -> Result<relay::connector::Output, relay::connector::Failure> {
        let invocation = request.invocation.as_ref().expect("authorized context");
        assert_eq!(invocation.client_service, "fixture-client");
        assert!(!invocation.authorization_receipt_id.is_empty());
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Err(tonic::Status::unavailable("response lost after side effect").into())
    }
}

fn workload_lookup(
    body: &[u8],
    client: &str,
    identity: &str,
) -> Request<wire::GetExecutionRequest> {
    let mut request = platform_client::request(wire::GetExecutionRequest {
        subject: Some(sdk::PlatformSubject {
            client_service: client.into(),
            identity: Some(sdk::platform_subject::Identity::WorkloadId(identity.into())),
        }),
        body: serde_json::to_vec(&ExecutionLookup {
            execution_body: String::from_utf8(body.to_vec()).unwrap(),
            binding: None,
            delegation_id: None,
            reconcile: None,
            writer_fence: None,
        })
        .unwrap(),
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(identity.into()));
    request
}
fn delegated_request(
    payload: &ExecutionPayload,
    credential: &str,
) -> Request<wire::ExecuteRequest> {
    let body = serde_json::to_vec(payload).unwrap();
    let proof = super::proof::tests::signed_proof(credential, &Sha256::digest(&body)).1;
    let mut request = platform_client::request(wire::ExecuteRequest {
        subject: Some(sdk::PlatformSubject {
            client_service: payload.client_service.clone(),
            identity: Some(sdk::platform_subject::Identity::Delegation(
                sdk::PlatformDelegationProof {
                    delegation_id: payload.delegation_id.clone().unwrap(),
                    credential: credential.into(),
                    proof,
                },
            )),
        }),
        body,
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    request
}
fn delegated_lookup(
    payload: &ExecutionPayload,
    authority: &mutations::Outcome,
) -> Request<wire::GetExecutionRequest> {
    delegated_lookup_binding(payload, authority, payload.binding.clone())
}
fn delegated_lookup_binding(
    payload: &ExecutionPayload,
    authority: &mutations::Outcome,
    binding: Option<sdk::PlatformBinding>,
) -> Request<wire::GetExecutionRequest> {
    let body = serde_json::to_vec(&ExecutionLookup {
        execution_body: serde_json::to_string(payload).unwrap(),
        binding,
        delegation_id: Some(authority.delegation_id.clone()),
        reconcile: None,
        writer_fence: None,
    })
    .unwrap();
    let mut request = platform_client::request(wire::GetExecutionRequest {
        subject: Some(sdk::PlatformSubject {
            client_service: payload.client_service.clone(),
            identity: Some(sdk::platform_subject::Identity::Delegation(
                sdk::PlatformDelegationProof {
                    delegation_id: authority.delegation_id.clone(),
                    credential: authority.credential.clone(),
                    proof: super::proof::tests::signed_proof(
                        &authority.credential,
                        &Sha256::digest(&body),
                    )
                    .1,
                },
            )),
        }),
        body,
    });
    request
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    request
}
fn session(id: &(String, String)) -> p::PlatformHumanSession {
    p::PlatformHumanSession {
        human_id: id.0.clone(),
        session_id: id.1.clone(),
        origin: "https://proompteng.ai".into(),
    }
}
fn resource(id: &str) -> p::PlatformResource {
    p::PlatformResource {
        kind: "kubernetes.namespace".into(),
        id: id.into(),
        target: String::new(),
    }
}
async fn access_requests(
    owner: &crate::store::Database,
    database: &crate::store::Database,
    native: &crate::native::Native,
    humans: &[(String, String)],
    administrator: &p::PlatformHumanSession,
) {
    use super::requests;
    let connection = owner.pool.get().await.unwrap();
    let workspace = crate::registry::configured().unwrap().workspaces[0]
        .id
        .clone();
    let requester = session(&humans[3]);
    let target = resource("galactic/11111111-1111-4111-8111-111111111111");
    let mut create = p::CreatePlatformAccessRequestRequest {
        operation_id: Uuid::new_v4().to_string(),
        requester: Some(requester.clone()),
        workspace_id: workspace.clone(),
        resource: Some(target.clone()),
        actions: vec![
            "kubernetes.status.read".into(),
            "kubernetes.logs.read".into(),
        ],
        reason: "Read namespace state for a support investigation".into(),
    };
    let caller = crate::registry::configured()
        .unwrap()
        .service(policy::BFF_ID)
        .unwrap();
    assert!(
        requests::requestable(native, caller, &requester.human_id)
            .await
            .unwrap()
            .iter()
            .any(|scope| scope.resource.as_ref() == Some(&target))
    );
    let first = mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::RequestAccess(create.clone()),
    )
    .await
    .unwrap();
    assert!(first.decision.allowed);
    assert!(
        !native
            .check(
                &authorization::resource_checks(
                    &target,
                    "kubernetes.status.read",
                    "human",
                    &requester.human_id
                )
                .unwrap()
            )
            .await
            .unwrap()
            .0
    );
    create.actions.reverse();
    let renewed = Uuid::new_v4();
    crate::control_integration::seed_session(&connection, renewed, &requester.human_id, "4").await;
    create.requester.as_mut().unwrap().session_id = renewed.to_string();
    assert_eq!(
        mutations::execute(
            database,
            native,
            policy::BFF_ID,
            Command::RequestAccess(create.clone())
        )
        .await
        .unwrap()
        .decision
        .audit_receipt_id,
        first.decision.audit_receipt_id
    );
    let mut duplicate = create.clone();
    duplicate.operation_id = Uuid::new_v4().to_string();
    assert_eq!(
        mutations::execute(
            database,
            native,
            policy::BFF_ID,
            Command::RequestAccess(duplicate.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::AlreadyExists
    );
    duplicate.workspace_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".into();
    assert_eq!(
        mutations::execute(
            database,
            native,
            policy::BFF_ID,
            Command::RequestAccess(duplicate)
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    let list = p::ListPlatformAccessRequestsRequest {
        administrator: Some(administrator.clone()),
        workspace_id: workspace.clone(),
        ..Default::default()
    };
    assert_eq!(
        requests::list(database, native, ADMIN, list.clone())
            .await
            .unwrap()
            .requests
            .len(),
        1
    );
    assert_eq!(
        requests::list(database, native, policy::BFF_ID, list.clone())
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let mut review = p::ReviewPlatformAccessRequestRequest {
        operation_id: Uuid::new_v4().to_string(),
        administrator: Some(administrator.clone()),
        workspace_id: workspace.clone(),
        request_id: create.operation_id.clone(),
        decision: p::PlatformAccessRequestDecision::Approve as i32,
        reason: "Approved bounded namespace support reads".into(),
    };
    let mut wrong_workspace = review.clone();
    wrong_workspace.workspace_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".into();
    assert_eq!(
        mutations::execute(
            database,
            native,
            ADMIN,
            Command::ReviewAccess(wrong_workspace)
        )
        .await
        .unwrap_err()
        .code(),
        Code::NotFound
    );
    assert_eq!(
        mutations::execute(
            database,
            native,
            policy::BFF_ID,
            Command::ReviewAccess(review.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE id=$1",
            &[&Uuid::parse_str(&administrator.session_id).unwrap()],
        )
        .await
        .unwrap();
    assert!(
        mutations::execute(
            database,
            native,
            ADMIN,
            Command::ReviewAccess(review.clone())
        )
        .await
        .unwrap_err()
        .message()
        .contains("multifactor authentication required")
    );
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE id=$1",
            &[&Uuid::parse_str(&administrator.session_id).unwrap()],
        )
        .await
        .unwrap();
    connection.batch_execute("CREATE FUNCTION ofz.fixture_interrupt_access_request() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.receipt->>'platform_action'='ofz.access_requests.review' THEN RAISE EXCEPTION 'isolated request interruption'; END IF; RETURN NEW; END $$; CREATE TRIGGER fixture_interrupt_access_request BEFORE INSERT ON ofz.audit FOR EACH ROW EXECUTE FUNCTION ofz.fixture_interrupt_access_request();").await.unwrap();
    assert!(
        mutations::execute(
            database,
            native,
            ADMIN,
            Command::ReviewAccess(review.clone())
        )
        .await
        .is_err()
    );
    assert!(
        native
            .applied(&format!("platform-command/{}", review.operation_id))
            .await
            .unwrap()
            .0
    );
    assert_eq!(
        connection
            .query_one(
                "SELECT state FROM ofz.platform_access_requests WHERE id=$1",
                &[&Uuid::parse_str(&create.operation_id).unwrap()]
            )
            .await
            .unwrap()
            .get::<_, i16>(0),
        1
    );
    connection.batch_execute("DROP TRIGGER fixture_interrupt_access_request ON ofz.audit; DROP FUNCTION ofz.fixture_interrupt_access_request();").await.unwrap();
    let approved = mutations::execute(
        database,
        native,
        ADMIN,
        Command::ReviewAccess(review.clone()),
    )
    .await
    .unwrap();
    assert!(
        native
            .check(
                &authorization::resource_checks(
                    &target,
                    "kubernetes.status.read",
                    "human",
                    &requester.human_id
                )
                .unwrap()
            )
            .await
            .unwrap()
            .0
    );
    assert!(
        requests::list(database, native, ADMIN, list.clone())
            .await
            .unwrap()
            .requests
            .is_empty()
    );
    let history_request = p::ListPlatformAccessRequestsRequest {
        history: true,
        ..list.clone()
    };
    let history = requests::list(database, native, ADMIN, history_request.clone())
        .await
        .unwrap();
    assert_eq!(history.requests.len(), 1);
    assert_eq!(
        history.requests[0].state,
        p::PlatformAccessRequestState::Approved as i32
    );
    assert_eq!(history.requests[0].decision_reason, review.reason);
    let direct = requests::list(
        database,
        native,
        ADMIN,
        p::ListPlatformAccessRequestsRequest {
            request_id: create.operation_id.clone(),
            ..list.clone()
        },
    )
    .await
    .unwrap();
    assert_eq!(direct.requests.len(), 1);
    assert_eq!(direct.requests[0].id, create.operation_id);
    assert_eq!(
        direct.requests[0].state,
        p::PlatformAccessRequestState::Approved as i32
    );
    assert!(
        requests::list(
            database,
            native,
            ADMIN,
            p::ListPlatformAccessRequestsRequest {
                request_id: Uuid::new_v4().to_string(),
                ..list.clone()
            }
        )
        .await
        .unwrap()
        .requests
        .is_empty()
    );

    // Equal timestamps exercise the UUID tie breaker rather than relying on clock precision.
    connection.execute("INSERT INTO ofz.platform_access_requests(id,issuer_id,client_service,workspace_id,resource,actions,scope_hash,reason,state,decision_reason,created_at_ms,updated_at_ms) SELECT gen_random_uuid(),issuer_id,client_service,workspace_id,resource,actions,scope_hash,'fixture history page',state,decision_reason,created_at_ms,updated_at_ms FROM ofz.platform_access_requests CROSS JOIN generate_series(1,129) WHERE id=$1", &[&Uuid::parse_str(&create.operation_id).unwrap()]).await.unwrap();
    let first = requests::list(database, native, ADMIN, history_request.clone())
        .await
        .unwrap();
    assert_eq!(first.requests.len(), 128);
    assert!(!first.cursor.is_empty());
    let second = requests::list(
        database,
        native,
        ADMIN,
        p::ListPlatformAccessRequestsRequest {
            cursor: first.cursor.clone(),
            ..history_request.clone()
        },
    )
    .await
    .unwrap();
    assert_eq!(second.requests.len(), 2);
    assert!(second.cursor.is_empty());
    assert!(
        second
            .requests
            .iter()
            .all(|item| !first.requests.iter().any(|previous| previous.id == item.id))
    );
    assert_eq!(
        requests::list(
            database,
            native,
            ADMIN,
            p::ListPlatformAccessRequestsRequest {
                cursor: "invalid".into(),
                ..history_request
            }
        )
        .await
        .unwrap_err()
        .code(),
        Code::InvalidArgument
    );
    connection
        .execute(
            "DELETE FROM ofz.platform_access_requests WHERE reason='fixture history page'",
            &[],
        )
        .await
        .unwrap();
    let cancel = p::CancelPlatformAccessRequestRequest {
        operation_id: Uuid::new_v4().to_string(),
        requester: Some(requester.clone()),
        request_id: create.operation_id.clone(),
    };
    assert_eq!(
        mutations::execute(
            database,
            native,
            policy::BFF_ID,
            Command::CancelAccess(cancel)
        )
        .await
        .unwrap_err()
        .code(),
        Code::FailedPrecondition
    );
    let version = database.state().await.unwrap().version;
    native
        .apply(
            &Uuid::new_v4().to_string(),
            version,
            &[
                Update::delete(Relationship::new(
                    "kubernetes_namespace",
                    &target.id,
                    "status_reader",
                    "human",
                    &requester.human_id,
                )),
                Update::delete(Relationship::new(
                    "kubernetes_namespace",
                    &target.id,
                    "log_reader",
                    "human",
                    &requester.human_id,
                )),
            ],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    assert_eq!(
        mutations::execute(
            database,
            native,
            ADMIN,
            Command::ReviewAccess(review.clone())
        )
        .await
        .unwrap()
        .decision
        .audit_receipt_id,
        approved.decision.audit_receipt_id
    );
    assert!(
        !native
            .check(
                &authorization::resource_checks(
                    &target,
                    "kubernetes.status.read",
                    "human",
                    &requester.human_id
                )
                .unwrap()
            )
            .await
            .unwrap()
            .0
    );
    create.operation_id = Uuid::new_v4().to_string();
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::RequestAccess(create.clone()),
    )
    .await
    .unwrap();
    let mut cancel = p::CancelPlatformAccessRequestRequest {
        operation_id: Uuid::new_v4().to_string(),
        requester: Some(session(&humans[2])),
        request_id: create.operation_id.clone(),
    };
    assert_eq!(
        mutations::execute(
            database,
            native,
            policy::BFF_ID,
            Command::CancelAccess(cancel.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::NotFound
    );
    cancel.requester = Some(requester);
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::CancelAccess(cancel.clone()),
    )
    .await
    .unwrap();
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::CancelAccess(cancel),
    )
    .await
    .unwrap();
    create.operation_id = Uuid::new_v4().to_string();
    mutations::execute(
        database,
        native,
        policy::BFF_ID,
        Command::RequestAccess(create.clone()),
    )
    .await
    .unwrap();
    review.operation_id = Uuid::new_v4().to_string();
    review.request_id = create.operation_id;
    review.decision = p::PlatformAccessRequestDecision::Decline as i32;
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE id=$1",
            &[&Uuid::parse_str(&administrator.session_id).unwrap()],
        )
        .await
        .unwrap();
    mutations::execute(database, native, ADMIN, Command::ReviewAccess(review))
        .await
        .unwrap();
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE id=$1",
            &[&Uuid::parse_str(&administrator.session_id).unwrap()],
        )
        .await
        .unwrap();
    assert!(
        requests::list(database, native, ADMIN, list)
            .await
            .unwrap()
            .requests
            .is_empty()
    );
}
fn check(id: &str) -> p::CheckPlatformAccessRequest {
    p::CheckPlatformAccessRequest {
        operation_id: Uuid::new_v4().to_string(),
        subject: Some(p::PlatformSubject {
            client_service: "opencode".into(),
            identity: Some(p::platform_subject::Identity::WorkloadId(OPENCODE.into())),
        }),
        action: "kubernetes.status.read".into(),
        resources: vec![resource(id)],
        request_hash: Sha256::digest(b"isolated platform fixture").to_vec(),
        ..Default::default()
    }
}
async fn workspace_administration(
    owner: &crate::store::Database,
    database: &crate::store::Database,
    native: &crate::native::Native,
    humans: &[(String, String)],
) {
    use super::workspaces;
    let connection = owner.pool.get().await.unwrap();
    let workspace = crate::registry::configured().unwrap().workspaces[0]
        .id
        .clone();
    let other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let mut sessions = Vec::new();
    for (index, human) in humans.iter().take(3).enumerate() {
        let id = Uuid::new_v4();
        crate::control_integration::seed_session(
            &connection,
            id,
            &human.0,
            &(index + 1).to_string(),
        )
        .await;
        connection
            .execute(
                "UPDATE ofz.sessions SET gateway_service='platform-admin' WHERE id=$1",
                &[&id],
            )
            .await
            .unwrap();
        sessions.push(p::PlatformHumanSession {
            human_id: human.0.clone(),
            session_id: id.to_string(),
            origin: "https://admin.proompteng.ai".into(),
        });
    }
    // Global platform administration does not override a workspace administrator's removal.
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[Update::delete(Relationship::new(
                "platform_workspace",
                other,
                "administrator",
                "human",
                &humans[0].0,
            ))],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    let list = workspaces::list(
        database,
        native,
        ADMIN,
        p::ListPlatformWorkspacesRequest {
            administrator: Some(sessions[0].clone()),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        list.workspaces
            .iter()
            .map(|space| space.id.as_str())
            .collect::<Vec<_>>(),
        [&workspace]
    );
    assert_eq!(
        workspaces::get(
            database,
            native,
            ADMIN,
            p::GetPlatformWorkspaceRequest {
                administrator: Some(sessions[0].clone()),
                workspace_id: other.into()
            }
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    assert_eq!(
        workspaces::get(
            database,
            native,
            ADMIN,
            p::GetPlatformWorkspaceRequest {
                administrator: Some(session(&humans[0])),
                workspace_id: workspace.clone()
            }
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    let mut grant = p::WritePolicyRelationshipsRequest {
        operation_id: Uuid::new_v4().to_string(),
        administrator: Some(sessions[0].clone()),
        expected_policy_version: database.state().await.unwrap().version,
        workspace_id: workspace.clone(),
        reason: "workspace administration without global administrator role".into(),
        relationships: vec![p::PolicyRelationship {
            resource: Some(p::PlatformResource {
                kind: "platform.workspace".into(),
                id: workspace.clone(),
                target: String::new(),
            }),
            relation: "administrator".into(),
            subject_kind: "human".into(),
            subject_id: humans[2].0.clone(),
            enabled: true,
        }],
    };
    let mut inadmissible = grant.clone();
    inadmissible.operation_id = Uuid::new_v4().to_string();
    inadmissible.relationships[0].subject_id = "d".repeat(64);
    let rejected = mutations::execute(
        database,
        native,
        ADMIN,
        Command::Relationships(inadmissible),
    )
    .await
    .unwrap_err();
    assert_eq!(rejected.code(), Code::PermissionDenied);
    assert_eq!(
        rejected.metadata().get("x-ofz-command-outcome").unwrap(),
        "rejected"
    );
    mutations::execute(
        database,
        native,
        ADMIN,
        Command::Relationships(grant.clone()),
    )
    .await
    .unwrap();
    let detail = workspaces::get(
        database,
        native,
        ADMIN,
        p::GetPlatformWorkspaceRequest {
            administrator: Some(sessions[2].clone()),
            workspace_id: workspace.clone(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        detail
            .members
            .iter()
            .find(|member| member.human_id == humans[2].0)
            .unwrap()
            .role,
        p::PlatformWorkspaceRole::Administrator as i32
    );
    grant.operation_id = Uuid::new_v4().to_string();
    grant.administrator = Some(sessions[2].clone());
    grant.expected_policy_version = database.state().await.unwrap().version;
    grant.relationships = vec![p::PolicyRelationship {
        resource: Some(resource("galactic/33333333-3333-4333-8333-333333333333")),
        relation: "status_reader".into(),
        subject_kind: "human".into(),
        subject_id: humans[2].0.clone(),
        enabled: true,
    }];
    assert_eq!(
        mutations::execute(
            database,
            native,
            ADMIN,
            Command::Relationships(grant.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    grant.relationships = humans
        .iter()
        .take(3)
        .map(|human| p::PolicyRelationship {
            resource: Some(p::PlatformResource {
                kind: "platform.workspace".into(),
                id: workspace.clone(),
                target: String::new(),
            }),
            relation: "administrator".into(),
            subject_kind: "human".into(),
            subject_id: human.0.clone(),
            enabled: false,
        })
        .collect();
    grant.operation_id = Uuid::new_v4().to_string();
    let rejected = mutations::execute(database, native, ADMIN, Command::Relationships(grant))
        .await
        .unwrap_err();
    assert_eq!(rejected.code(), Code::FailedPrecondition);
    assert_eq!(
        rejected.metadata().get("x-ofz-command-outcome").unwrap(),
        "rejected"
    );
    let activity = workspaces::activity(
        database,
        native,
        ADMIN,
        p::ReadWorkspaceActivityRequest {
            administrator: Some(sessions[2].clone()),
            workspace_id: workspace.clone(),
            cursor: String::new(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!activity.receipts.is_empty());
    let filtered = workspaces::activity(
        database,
        native,
        ADMIN,
        p::ReadWorkspaceActivityRequest {
            administrator: Some(sessions[2].clone()),
            workspace_id: workspace.clone(),
            action: "ofz.relationships.write".into(),
            outcome: "allowed".into(),
            actor_id: sessions[0].human_id.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(!filtered.receipts.is_empty());
    assert!(filtered.receipts.iter().all(|receipt| receipt.allowed
        && receipt.platform_action == "ofz.relationships.write"
        && receipt.actor.as_ref().unwrap().identity
            == Some(p::actor::Identity::HumanId(sessions[0].human_id.clone()))));
    assert_eq!(
        workspaces::activity(
            database,
            native,
            ADMIN,
            p::ReadWorkspaceActivityRequest {
                administrator: Some(sessions[2].clone()),
                workspace_id: workspace.clone(),
                outcome: "invalid".into(),
                ..Default::default()
            }
        )
        .await
        .unwrap_err()
        .code(),
        Code::InvalidArgument
    );
    for receipt in &activity.receipts {
        let stored = connection
            .query_one(
                "SELECT sequence,created_at_ms FROM ofz.audit WHERE id=$1",
                &[&Uuid::parse_str(&receipt.id).unwrap()],
            )
            .await
            .unwrap();
        assert_eq!(
            receipt.created_at_unix_ms,
            stored.get::<_, i64>(1) as u64,
            "workspace activity must include the database audit timestamp"
        );
        assert_eq!(receipt.sequence, stored.get::<_, i64>(0) as u64);
    }
    assert!(
        activity
            .receipts
            .iter()
            .all(|receipt| receipt.platform_workspace_id == workspace)
    );
    assert_eq!(
        workspaces::activity(
            database,
            native,
            ADMIN,
            p::ReadWorkspaceActivityRequest {
                administrator: Some(sessions[2].clone()),
                workspace_id: other.into(),
                cursor: String::new(),
                ..Default::default()
            }
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    assert_eq!(
        onboarding::execute(owner, native).await.unwrap(),
        onboarding::execute(owner, native).await.unwrap()
    );
    assert!(
        workspaces::manage(native, other, &humans[0].0)
            .await
            .is_err()
    );
    let demotion = p::WritePolicyRelationshipsRequest {
        operation_id: Uuid::new_v4().to_string(),
        administrator: Some(sessions[2].clone()),
        workspace_id: workspace.clone(),
        expected_policy_version: database.state().await.unwrap().version,
        reason: "recover a committed workspace self-demotion".into(),
        relationships: ["member", "administrator"]
            .into_iter()
            .map(|relation| p::PolicyRelationship {
                resource: Some(p::PlatformResource {
                    kind: "platform.workspace".into(),
                    id: workspace.clone(),
                    target: String::new(),
                }),
                relation: relation.into(),
                subject_kind: "human".into(),
                subject_id: humans[2].0.clone(),
                enabled: relation == "member",
            })
            .collect(),
    };
    let completed = mutations::execute(
        database,
        native,
        ADMIN,
        Command::Relationships(demotion.clone()),
    )
    .await
    .unwrap();
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE id=$1",
            &[&Uuid::parse_str(&sessions[2].session_id).unwrap()],
        )
        .await
        .unwrap();
    let recovered = mutations::execute(database, native, ADMIN, Command::Relationships(demotion))
        .await
        .unwrap();
    assert_eq!(
        completed.decision.audit_receipt_id,
        recovered.decision.audit_receipt_id
    );
    assert!(
        workspaces::manage(native, &workspace, &humans[2].0)
            .await
            .is_err()
    );
    let client_relationship = Relationship::new(
        "platform_workspace",
        &workspace,
        "client",
        "workload",
        &policy::workload_object_id(OPENCODE),
    );
    let registry = crate::registry::configured().unwrap();
    let opencode = registry.by_id("opencode").unwrap();
    assert!(
        !super::discovery::scopes(
            native,
            opencode,
            "workload",
            &policy::workload_object_id(OPENCODE)
        )
        .await
        .unwrap()
        .is_empty()
    );
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[Update::delete(client_relationship.clone())],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    assert!(
        !authorization::check(
            database,
            native,
            RELAY,
            check("galactic/11111111-1111-4111-8111-111111111111")
        )
        .await
        .unwrap()
        .allowed
    );
    onboarding::execute(owner, native).await.unwrap();
    assert!(
        super::discovery::scopes(
            native,
            opencode,
            "workload",
            &policy::workload_object_id(OPENCODE)
        )
        .await
        .unwrap()
        .is_empty()
    );
    assert!(
        !authorization::check(
            database,
            native,
            RELAY,
            check("galactic/11111111-1111-4111-8111-111111111111")
        )
        .await
        .unwrap()
        .allowed
    );
    native
        .apply(
            &Uuid::new_v4().to_string(),
            database.state().await.unwrap().version,
            &[Update::touch(client_relationship)],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, SpiceDB and TLS Kubernetes fixture from test-control.sh platform"]
async fn platform_policy_and_both_clients_execute_through_relay() {
    Box::pin(exercise_platform_and_clients()).await;
}

async fn exercise_platform_and_clients() {
    let (admin, database, native, humans) = setup().await;
    let connection = admin.pool.get().await.unwrap();
    let mut administrators = Vec::new();
    for (index, human) in humans.iter().enumerate() {
        let id = Uuid::new_v4();
        crate::control_integration::seed_session(
            &connection,
            id,
            &human.0,
            &(index + 1).to_string(),
        )
        .await;
        connection
            .execute(
                "UPDATE ofz.sessions SET gateway_service='platform-admin' WHERE id=$1",
                &[&id],
            )
            .await
            .unwrap();
        administrators.push(p::PlatformHumanSession {
            human_id: human.0.clone(),
            session_id: id.to_string(),
            origin: "https://admin.proompteng.ai".into(),
        });
    }

    native
        .write_schema(include_str!(
            "../../tests/fixtures/authorization-before-platform.zed"
        ))
        .await
        .unwrap();
    native
        .apply(
            &Uuid::new_v4().to_string(),
            1,
            &[
                Update::touch(Relationship::new(
                    "kube_namespace",
                    "galactic/retired",
                    "platform",
                    "platform",
                    "lab",
                )),
                Update::touch(Relationship::new(
                    "kube_namespace",
                    "galactic/retired",
                    "status_reader",
                    "human",
                    &humans[0].0,
                )),
                Update::touch(Relationship::new(
                    "platform",
                    "lab",
                    "kube_broker",
                    "workload",
                    &policy::workload_object_id(
                        "spiffe://proompteng.ai/ns/tengri/sa/tengri-kube-broker",
                    ),
                )),
            ],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=2", &[])
        .await
        .unwrap();
    let historical_operation = Uuid::new_v4();
    let historical_audit = Uuid::new_v4();
    let historical_receipt = crate::store::encode(&p::AuditReceipt {
        id: historical_audit.to_string(),
        operation_id: historical_operation.to_string(),
        allowed: true,
        workload_id: RELAY.into(),
        platform_client: "opencode".into(),
        platform_action: "kubernetes.status.read".into(),
        platform_resources: vec![
            "kubernetes.namespace/galactic/11111111-1111-4111-8111-111111111111#".into(),
        ],
        ..Default::default()
    })
    .unwrap();
    assert!(historical_receipt.get("platform_workspace_id").is_none());
    connection
        .execute(
            "INSERT INTO ofz.audit(id,receipt,target_hash) VALUES($1,$2,$3)",
            &[&historical_audit, &historical_receipt, &vec![0u8; 32]],
        )
        .await
        .unwrap();
    connection.execute("INSERT INTO ofz.platform_executions(operation_id,authorization_receipt_id,outcome,upstream_status,result_hash,audit_receipt_id) VALUES($1,$2,'succeeded',200,$3,$2)", &[&historical_operation, &historical_audit, &vec![0u8;32]]).await.unwrap();
    // The old control fixture seeds the original bootstrap state explicitly; never a production operation.
    let base_hash = native.schema_hash().await.unwrap();
    connection.execute("INSERT INTO ofz.bootstrap(fingerprint,manifest,schema_hash,bootstrap_audit_id,activation_audit_id,phase,bootstrap_receipt,activation_receipt) VALUES($1,'{}',$2,$3,$4,'active','{}','{}')", &[&vec![0u8;32],&base_hash,&Uuid::new_v4(),&Uuid::new_v4()]).await.unwrap();
    assert_eq!(
        onboarding::execute(&database, &native)
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    connection.batch_execute("CREATE FUNCTION ofz.fixture_interrupt_onboarding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.receipt->>'platform_action'='ofz.policies.onboard' THEN RAISE EXCEPTION 'isolated onboarding interruption'; END IF; RETURN NEW; END $$; CREATE TRIGGER fixture_interrupt_onboarding BEFORE INSERT ON ofz.audit FOR EACH ROW EXECUTE FUNCTION ofz.fixture_interrupt_onboarding();").await.unwrap();
    assert_eq!(
        onboarding::execute(&admin, &native)
            .await
            .unwrap_err()
            .code(),
        Code::Unavailable
    );
    assert_eq!(
        connection
            .query_one(
                "SELECT count(*) FROM ofz.platform_policy_installations WHERE NOT completed",
                &[]
            )
            .await
            .unwrap()
            .get::<_, i64>(0),
        1
    );
    assert!(onboarding::verify(&database).await.is_err());
    assert!(onboarding::verify_configuration(&database).await.is_err());
    assert_eq!(
        native.schema_hash().await.unwrap(),
        onboarding::expected_schema_hash().unwrap()
    );
    connection.batch_execute("DROP TRIGGER fixture_interrupt_onboarding ON ofz.audit; DROP FUNCTION ofz.fixture_interrupt_onboarding();").await.unwrap();
    let revision = onboarding::execute(&admin, &native).await.unwrap();
    assert_eq!(
        onboarding::execute(&admin, &native).await.unwrap(),
        revision
    );
    assert_eq!(
        connection
            .query_one("SELECT schema_hash FROM ofz.bootstrap", &[])
            .await
            .unwrap()
            .get::<_, Vec<u8>>(0),
        base_hash
    );
    onboarding::verify(&database).await.unwrap();
    assert_eq!(
        connection
            .query_one(
                "SELECT workspace_id FROM ofz.platform_executions WHERE operation_id=$1",
                &[&historical_operation]
            )
            .await
            .unwrap()
            .get::<_, Uuid>(0)
            .to_string(),
        crate::registry::configured().unwrap().workspaces[0].id
    );
    assert_eq!(
        connection
            .query_one(
                "SELECT receipt FROM ofz.audit WHERE id=$1",
                &[&historical_audit]
            )
            .await
            .unwrap()
            .get::<_, serde_json::Value>(0),
        historical_receipt
    );
    access_requests(&admin, &database, &native, &humans, &administrators[0]).await;
    let namespace = "11111111-1111-4111-8111-111111111111".to_string();
    let resource_id = format!("galactic/{namespace}");
    assert!(
        !authorization::check(&database, &native, RELAY, check(&resource_id))
            .await
            .unwrap()
            .allowed
    );
    let mut assignments = vec![
        p::PolicyRelationship {
            resource: Some(resource(&resource_id)),
            relation: "status_reader".into(),
            subject_kind: "workload".into(),
            subject_id: OPENCODE.into(),
            enabled: true,
        },
        p::PolicyRelationship {
            resource: Some(resource(&resource_id)),
            relation: "status_reader".into(),
            subject_kind: "human".into(),
            subject_id: humans[0].0.clone(),
            enabled: true,
        },
        p::PolicyRelationship {
            resource: Some(resource(&resource_id)),
            relation: "log_reader".into(),
            subject_kind: "human".into(),
            subject_id: humans[0].0.clone(),
            enabled: true,
        },
    ];
    assignments.extend([FIXTURE_FIRST, FIXTURE_SECOND].into_iter().map(|identity| {
        p::PolicyRelationship {
            resource: Some(resource(&resource_id)),
            relation: "status_reader".into(),
            subject_kind: "workload".into(),
            subject_id: identity.into(),
            enabled: true,
        }
    }));
    let mut write = p::WritePolicyRelationshipsRequest {
        workspace_id: crate::registry::configured().unwrap().workspaces[0]
            .id
            .clone(),
        operation_id: Uuid::new_v4().to_string(),
        administrator: Some(administrators[0].clone()),
        expected_policy_version: database.state().await.unwrap().version,
        relationships: assignments,
        reason: "isolated namespace policy onboarding".into(),
    };
    let mut forged = write.clone();
    forged.administrator = Some(administrators[2].clone());
    assert_eq!(
        mutations::execute(&database, &native, ADMIN, Command::Relationships(forged))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let state = database.state().await.unwrap();
    crate::commands::execute(
        &database,
        &native,
        policy::BFF_ID,
        p::ExecuteCommandRequest {
            operation_id: write.operation_id.clone(),
            expected_version: state.version,
            reason: "prove command marker domain separation".into(),
            context: Some(p::RequestContext {
                actor: Some(p::Actor {
                    identity: Some(p::actor::Identity::HumanId(humans[0].0.clone())),
                }),
                session_id: humans[0].1.clone(),
                trace_id: Uuid::new_v4().to_string(),
                deadline_unix_ms: state.now_ms + 25000,
                origin: "https://proompteng.ai".into(),
                contract_version: crate::CONTRACT_VERSION,
                ..Default::default()
            }),
            command: Some(p::execute_command_request::Command::SetQuota(p::SetQuota {
                human_id: humans[0].0.clone(),
                total_workspaces: 2,
                active_workspaces: 1,
                retained_bytes: 64 * 1024 * 1024 * 1024,
            })),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    write.expected_policy_version = database.state().await.unwrap().version;
    let applied = mutations::execute(
        &database,
        &native,
        ADMIN,
        Command::Relationships(write.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        mutations::execute(&database, &native, ADMIN, Command::Relationships(write))
            .await
            .unwrap()
            .decision
            .audit_receipt_id,
        applied.decision.audit_receipt_id
    );
    {
        use p::platform_authorization_service_server::PlatformAuthorizationService;
        let service = super::service::Service::new(
            database.clone(),
            native.clone(),
            crate::sessions::Issuer::new("https://identity.invalid/realms/tengri".into()).unwrap(),
            super::providers::Providers::disabled(),
            super::result_store::ResultStore::disabled(),
        );
        let query = p::ReadPolicyRelationshipsRequest {
            workspace_id: crate::registry::configured().unwrap().workspaces[0]
                .id
                .clone(),
            administrator: Some(administrators[0].clone()),
            resource: Some(resource(&resource_id)),
            subject_kind: "workload".into(),
            subject_id: OPENCODE.into(),
        };
        let rpc = |value: p::ReadPolicyRelationshipsRequest, peer: &str| {
            let mut request = Request::new(value);
            request
                .metadata_mut()
                .insert("x-ofz-contract-version", "1".parse().unwrap());
            request
                .extensions_mut()
                .insert(crate::transport::Peer(peer.into()));
            request
        };
        connection
            .execute(
                "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE human_id=$1",
                &[&humans[0].0],
            )
            .await
            .unwrap();
        let snapshot = service
            .read_policy_relationships(rpc(query.clone(), ADMIN))
            .await
            .unwrap()
            .into_inner();
        connection
            .execute(
                "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE human_id=$1",
                &[&humans[0].0],
            )
            .await
            .unwrap();
        assert_eq!(snapshot.relations, vec!["status_reader"]);
        assert_eq!(
            snapshot.policy_version,
            database.state().await.unwrap().version
        );
        let mut denied = query.clone();
        denied.administrator = Some(administrators[2].clone());
        assert_eq!(
            service
                .read_policy_relationships(rpc(denied, ADMIN))
                .await
                .unwrap_err()
                .code(),
            Code::PermissionDenied
        );
        assert_eq!(
            service
                .read_policy_relationships(rpc(query.clone(), OPENCODE))
                .await
                .unwrap_err()
                .code(),
            Code::PermissionDenied
        );
        let mut unknown = query;
        unknown.subject_id = "spiffe://proompteng.ai/ns/unknown/sa/unknown".into();
        assert_eq!(
            service
                .read_policy_relationships(rpc(unknown, ADMIN))
                .await
                .unwrap_err()
                .code(),
            Code::InvalidArgument
        );
    }
    workspace_administration(&admin, &database, &native, &humans).await;
    assert!(
        authorization::check(&database, &native, RELAY, check(&resource_id))
            .await
            .unwrap()
            .allowed
    );
    assert_eq!(
        authorization::check(&database, &native, RELAY, check("galactic/other-namespace"))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    assert_eq!(
        authorization::check(&database, &native, policy::BFF_ID, check(&resource_id))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let execution = check(&resource_id);
    let authorized = authorization::check(&database, &native, RELAY, execution.clone())
        .await
        .unwrap();
    let start = p::RecordPlatformExecutionRequest {
        operation_id: execution.operation_id.clone(),
        authorization_receipt_id: authorized.audit_receipt_id,
        request_hash: execution.request_hash.clone(),
        outcome: "started".into(),
        ..Default::default()
    };
    let no_results = super::result_store::ResultStore::disabled();
    executions::record(&database, &no_results, RELAY, start.clone())
        .await
        .unwrap();
    let mut observation = execution.clone();
    observation.request_hash = Sha256::digest(b"distinct status observation").to_vec();
    let observed = executions::get(
        &database,
        &native,
        RELAY,
        p::GetPlatformExecutionRequest {
            authorization: Some(observation),
            execution_request_hash: execution.request_hash.clone(),
            ..Default::default()
        },
    )
    .await
    .unwrap()
    .execution
    .unwrap();
    assert_eq!(observed.outcome, "started");
    assert!(observed.result_hash.is_empty());
    assert_eq!(
        observed.authorization_receipt_id,
        start.authorization_receipt_id
    );
    assert_eq!(
        executions::record(&database, &no_results, RELAY, start.clone())
            .await
            .unwrap_err()
            .code(),
        Code::AlreadyExists
    );
    // An interrupted start owns the operation forever; outcome retries remain idempotent.
    let completed = p::RecordPlatformExecutionRequest {
        outcome: "succeeded".into(),
        upstream_status: 200,
        result_hash: Sha256::digest(b"isolated result").to_vec(),
        ..start
    };
    let first = executions::record(&database, &no_results, RELAY, completed.clone())
        .await
        .unwrap();
    assert_eq!(
        executions::record(&database, &no_results, RELAY, completed)
            .await
            .unwrap()
            .audit_receipt_id,
        first.audit_receipt_id
    );
    let concurrent = check(&resource_id);
    let first = authorization::check(&database, &native, RELAY, concurrent.clone())
        .await
        .unwrap();
    let second = authorization::check(&database, &native, RELAY, concurrent.clone())
        .await
        .unwrap();
    connection.batch_execute("CREATE FUNCTION ofz.fixture_pause_execution_start() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.2); RETURN NEW; END $$; CREATE TRIGGER fixture_pause_execution_start BEFORE INSERT ON ofz.platform_executions FOR EACH ROW EXECUTE FUNCTION ofz.fixture_pause_execution_start();").await.unwrap();
    let start = p::RecordPlatformExecutionRequest {
        operation_id: concurrent.operation_id.clone(),
        authorization_receipt_id: first.audit_receipt_id,
        request_hash: concurrent.request_hash,
        outcome: "started".into(),
        ..Default::default()
    };
    let other = p::RecordPlatformExecutionRequest {
        authorization_receipt_id: second.audit_receipt_id,
        ..start.clone()
    };
    let (first, second) = tokio::join!(
        executions::record(&database, &no_results, RELAY, start),
        executions::record(&database, &no_results, RELAY, other)
    );
    connection.batch_execute("DROP TRIGGER fixture_pause_execution_start ON ofz.platform_executions; DROP FUNCTION ofz.fixture_pause_execution_start();").await.unwrap();
    assert!(
        first.is_ok() ^ second.is_ok(),
        "only one executor may own the start"
    );
    assert_eq!(
        first.err().or_else(|| second.err()).unwrap().code(),
        Code::AlreadyExists
    );
    assert_eq!(connection.query_one("SELECT count(*) FROM ofz.audit WHERE receipt->>'operation_id'=$1 AND receipt->>'platform_action'='relay.execution.started'", &[&concurrent.operation_id]).await.unwrap().get::<_,i64>(0), 1);
    let entered = std::sync::Arc::new(tokio::sync::Notify::new());
    let resume = std::sync::Arc::new(tokio::sync::Notify::new());
    let delayed = native
        .clone()
        .with_check_barrier(entered.clone(), resume.clone());
    let delayed_database = database.clone();
    let delayed_request = check(&resource_id);
    let admitted = tokio::spawn(async move {
        authorization::check(&delayed_database, &delayed, RELAY, delayed_request).await
    });
    entered.notified().await;
    tokio::time::sleep(std::time::Duration::from_millis(2100)).await;
    resume.notify_one();
    entered.notified().await;
    resume.notify_one();
    let admitted = admitted.await.unwrap().unwrap();
    assert!(admitted.allowed);
    assert!(admitted.valid_until_unix_ms > database.state().await.unwrap().now_ms);
    let workspace = Uuid::new_v4();
    let epoch = Uuid::new_v4();
    let reservation = Uuid::new_v4();
    connection.execute("INSERT INTO ofz.reservations(id,owner_id,home_bytes,workspace_uid,state) VALUES($1,$2,34359738368,$3,'enrolled')", &[&reservation,&humans[0].0,&workspace]).await.unwrap();
    connection.execute("INSERT INTO ofz.workspaces(uid,owner_id,home_uid,reservation_id,home_bytes,running,runtime_epoch) VALUES($1,$2,$3,$4,34359738368,true,$5)", &[&workspace,&humans[0].0,&Uuid::new_v4(),&reservation,&epoch]).await.unwrap();
    let version = database.state().await.unwrap().version;
    native
        .apply(
            &Uuid::new_v4().to_string(),
            version,
            &[
                Update::touch(Relationship::new(
                    "workspace",
                    &workspace.to_string(),
                    "owner",
                    "human",
                    &humans[0].0,
                )),
                Update::touch(Relationship::new(
                    "workspace",
                    &workspace.to_string(),
                    "platform",
                    "platform",
                    "lab",
                )),
            ],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    let automatic_target = "galactic/22222222-2222-4222-8222-222222222222".to_string();
    let automatic = p::PutPlatformConnectionRequest {
        operation_id: Uuid::new_v4().to_string(),
        issuer: Some(session(&humans[0])),
        client_service: "tengri-web".into(),
        connection_id: Uuid::new_v4().to_string(),
        expected_version: 0,
        client_reference: format!("{workspace}/automatic"),
        actions: vec!["kubernetes.status.read".into()],
        resources: vec![resource(&automatic_target)],
        binding: Some(p::PlatformBinding {
            service: "tengri".into(),
            id: workspace.to_string(),
            generation: epoch.to_string(),
        }),
    };
    let mut other_owner = automatic.clone();
    other_owner.operation_id = Uuid::new_v4().to_string();
    other_owner.issuer = Some(session(&humans[1]));
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::PutConnection(other_owner)
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    assert!(
        !native
            .check(&[crate::native::Check::new(
                "kubernetes_namespace",
                &automatic_target,
                "read_status",
                "human",
                &humans[1].0
            )])
            .await
            .unwrap()
            .0
    );
    // Connecting cannot grant permissions, including for a global administrator.
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::PutConnection(automatic.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    let workspace_id = crate::registry::configured().unwrap().workspaces[0]
        .id
        .clone();
    mutations::execute(
        &database,
        &native,
        ADMIN,
        Command::Relationships(p::WritePolicyRelationshipsRequest {
            operation_id: Uuid::new_v4().to_string(),
            administrator: Some(administrators[0].clone()),
            expected_policy_version: database.state().await.unwrap().version,
            workspace_id: workspace_id.clone(),
            reason: "approve status for workspace members".into(),
            relationships: vec![p::PolicyRelationship {
                resource: Some(resource(&automatic_target)),
                relation: "status_workspace".into(),
                subject_kind: "workspace".into(),
                subject_id: workspace_id.clone(),
                enabled: true,
            }],
        }),
    )
    .await
    .unwrap();
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    let automatic_saved = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::PutConnection(automatic.clone()),
    )
    .await
    .unwrap();
    assert!(automatic_saved.decision.allowed);
    assert!(
        native
            .check(&[crate::native::Check::new(
                "kubernetes_namespace",
                &automatic_target,
                "read_status",
                "human",
                &humans[0].0
            )])
            .await
            .unwrap()
            .0
    );
    assert!(
        !native
            .check(&[crate::native::Check::new(
                "kubernetes_namespace",
                &automatic_target,
                "read_logs",
                "human",
                &humans[0].0
            )])
            .await
            .unwrap()
            .0
    );
    let repeated = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::PutConnection(automatic.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        repeated.decision.audit_receipt_id,
        automatic_saved.decision.audit_receipt_id
    );
    let receipt: serde_json::Value = connection
        .query_one(
            "SELECT receipt FROM ofz.audit WHERE id=$1",
            &[&Uuid::parse_str(&automatic_saved.decision.audit_receipt_id).unwrap()],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(receipt["platform_workspace_id"], workspace_id);
    let version = database.state().await.unwrap().version;
    native
        .apply(
            &Uuid::new_v4().to_string(),
            version,
            &[Update::delete(Relationship::new(
                "kubernetes_namespace",
                &automatic_target,
                "status_workspace",
                "platform_workspace",
                &workspace_id,
            ))],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::PutConnection(automatic.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    assert!(
        !native
            .check(&[crate::native::Check::new(
                "kubernetes_namespace",
                &automatic_target,
                "read_status",
                "human",
                &humans[0].0
            )])
            .await
            .unwrap()
            .0
    );
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    // A workspace owner can delegate approved reads without being a platform administrator.
    let version = database.state().await.unwrap().version;
    native
        .apply(
            &Uuid::new_v4().to_string(),
            version,
            &[Update::delete(Relationship::new(
                "platform",
                "lab",
                "administrator",
                "human",
                &humans[0].0,
            ))],
        )
        .await
        .unwrap();
    connection
        .execute(
            "DELETE FROM ofz.memberships WHERE human_id=$1 AND role=2",
            &[&humans[0].0],
        )
        .await
        .unwrap();
    let mut denied_onboarding = automatic.clone();
    denied_onboarding.operation_id = Uuid::new_v4().to_string();
    denied_onboarding.connection_id = Uuid::new_v4().to_string();
    denied_onboarding.client_reference = format!("{workspace}/denied-onboarding");
    denied_onboarding.actions = vec!["kubernetes.events.read".into()];
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::PutConnection(denied_onboarding)
        )
        .await
        .unwrap_err()
        .code(),
        Code::PermissionDenied
    );
    assert!(
        !native
            .check(&[crate::native::Check::new(
                "kubernetes_namespace",
                &automatic_target,
                "read_events",
                "human",
                &humans[0].0
            )])
            .await
            .unwrap()
            .0
    );
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    let body_hash = Sha256::digest(b"delegation fixture").to_vec();
    let (thumbprint, _) = super::proof::tests::signed_proof(&"x".repeat(43), &body_hash);
    let create = p::CreatePlatformDelegationRequest {
        operation_id: Uuid::new_v4().to_string(),
        issuer: Some(session(&humans[0])),
        client_service: "tengri-web".into(),
        agent_id: Uuid::new_v4().to_string(),
        actions: vec![
            "kubernetes.status.read".into(),
            "kubernetes.logs.read".into(),
        ],
        resources: vec![resource(&resource_id)],
        proof_key_thumbprint: thumbprint.clone(),
        expires_at_unix_ms: database.state().await.unwrap().now_ms + 900_000,
        binding: Some(p::PlatformBinding {
            service: "tengri".into(),
            id: workspace.to_string(),
            generation: epoch.to_string(),
        }),
        connection_id: Uuid::new_v4().to_string(),
        expected_connection_version: 1,
    };
    let intent = p::PutPlatformConnectionRequest {
        operation_id: Uuid::new_v4().to_string(),
        issuer: create.issuer.clone(),
        client_service: create.client_service.clone(),
        connection_id: create.connection_id.clone(),
        expected_version: 0,
        client_reference: format!("{workspace}/galactic"),
        actions: create.actions.clone(),
        resources: create.resources.clone(),
        binding: create.binding.clone(),
    };
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    let saved = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::PutConnection(intent.clone()),
    )
    .await
    .unwrap();
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::PutConnection(intent.clone())
        )
        .await
        .unwrap()
        .decision
        .audit_receipt_id,
        saved.decision.audit_receipt_id
    );
    let listed = connections::list(
        &database,
        &native,
        policy::BFF_ID,
        p::ListPlatformConnectionsRequest {
            issuer: create.issuer.clone(),
            client_service: create.client_service.clone(),
            binding: create.binding.clone(),
        },
    )
    .await
    .unwrap()
    .connections;
    assert_eq!(listed.len(), 2);
    assert!(
        listed
            .iter()
            .any(|entry| entry.id == automatic.connection_id)
    );
    let listed = listed
        .iter()
        .find(|entry| entry.id == create.connection_id)
        .unwrap();
    assert!(listed.enabled);
    assert!(!listed.credential_active);
    assert!(listed.binding.as_ref().unwrap().generation.is_empty());
    let legacy_operation = Uuid::new_v4();
    let legacy = connection.execute("INSERT INTO ofz.platform_commands(operation_id,workload_id,fingerprint,prepared) VALUES($1,$2,$3,$4)", &[&legacy_operation,&policy::BFF_ID,&vec![0_u8;32],&serde_json::json!({"command":{"Create":{}}})]).await.unwrap_err();
    assert_eq!(
        legacy.as_db_error().unwrap().code(),
        &tokio_postgres::error::SqlState::CHECK_VIOLATION
    );
    assert!(
        !native
            .applied(&format!("platform-command/{legacy_operation}"))
            .await
            .unwrap()
            .0
    );
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    let consent_replay = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::PutConnection(intent.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        consent_replay.decision.audit_receipt_id,
        saved.decision.audit_receipt_id
    );
    let mut renewal = create.clone();
    renewal.operation_id = Uuid::new_v4().to_string();
    let renewed = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Create(renewal.clone()),
    )
    .await
    .unwrap();
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: create.issuer.clone(),
            delegation_id: renewed.delegation_id.clone(),
            proof_key_thumbprint: create.proof_key_thumbprint.clone(),
        }),
    )
    .await
    .unwrap();
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Revoke(p::RevokePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: create.issuer.clone(),
            delegation_id: renewed.delegation_id,
        }),
    )
    .await
    .unwrap();
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=0 WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    renewal.operation_id = Uuid::new_v4().to_string();
    assert!(
        mutations::execute(&database, &native, policy::BFF_ID, Command::Create(renewal))
            .await
            .unwrap_err()
            .message()
            .contains("multifactor authentication required")
    );
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    acknowledge_fixture_archive(&admin).await;
    let mut interrupted = create.clone();
    interrupted.operation_id = Uuid::new_v4().to_string();
    let recovery_database = database.clone();
    let recovery_native = native.clone();
    let recovery = tokio::spawn(async move {
        crate::commands::maintain_recovery(&recovery_database, &recovery_native).await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    assert!(!recovery.is_finished());
    connection.batch_execute("CREATE SEQUENCE ofz.fixture_recovery_attempt; GRANT USAGE ON SEQUENCE ofz.fixture_recovery_attempt TO ofz_api; CREATE FUNCTION ofz.fixture_interrupt_delegation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.receipt->>'platform_action'='ofz.delegations.create' THEN PERFORM nextval('ofz.fixture_recovery_attempt'); RAISE EXCEPTION 'isolated delegation interruption'; END IF; RETURN NEW; END $$; CREATE TRIGGER fixture_interrupt_delegation BEFORE INSERT ON ofz.audit FOR EACH ROW EXECUTE FUNCTION ofz.fixture_interrupt_delegation();").await.unwrap();
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::Create(interrupted.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::Unavailable
    );
    assert!(
        native
            .applied(&format!("platform-command/{}", interrupted.operation_id))
            .await
            .unwrap()
            .0
    );
    assert_eq!(
        onboarding::verify(&database).await.unwrap_err().code(),
        Code::Unavailable,
        "an interrupted command must report temporary unavailability, not an access constraint"
    );
    onboarding::verify_configuration(&database).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        while connection
            .query_one("SELECT last_value FROM ofz.fixture_recovery_attempt", &[])
            .await
            .unwrap()
            .get::<_, i64>(0)
            < 2
        {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the recovery worker must retry after a transient failure");
    connection.batch_execute("DROP TRIGGER fixture_interrupt_delegation ON ofz.audit; DROP FUNCTION ofz.fixture_interrupt_delegation(); DROP SEQUENCE ofz.fixture_recovery_attempt;").await.unwrap();
    let directory = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            match super::workspaces::list(
                &database,
                &native,
                ADMIN,
                p::ListPlatformWorkspacesRequest {
                    administrator: Some(administrators[0].clone()),
                },
            )
            .await
            {
                Ok(directory) => break directory,
                Err(error) if matches!(error.code(), Code::Unavailable | Code::Aborted) => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
                Err(error) => panic!("workspace directory recovery failed: {error}"),
            }
        }
    })
    .await
    .expect("workspace reads must recover without another command or a restart");
    assert!(!directory.workspaces.is_empty());
    super::workspaces::get(
        &database,
        &native,
        ADMIN,
        p::GetPlatformWorkspaceRequest {
            administrator: Some(administrators[0].clone()),
            workspace_id: directory.workspaces[0].id.clone(),
        },
    )
    .await
    .unwrap();
    recovery.abort();
    assert!(recovery.await.unwrap_err().is_cancelled());
    let recovered = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Create(interrupted),
    )
    .await
    .unwrap();
    assert!(recovered.credential.is_empty());
    assert!(
        !connection
            .query_one(
                "SELECT active FROM ofz.platform_delegations WHERE id=$1",
                &[&Uuid::parse_str(&recovered.delegation_id).unwrap()]
            )
            .await
            .unwrap()
            .get::<_, bool>(0)
    );
    let created = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Create(create.clone()),
    )
    .await
    .unwrap();
    assert!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::Create(create.clone())
        )
        .await
        .unwrap()
        .credential
        .is_empty()
    );
    let mut delegated = check(&resource_id);
    delegated.binding = create.binding.clone();
    delegated.subject = Some(p::PlatformSubject {
        client_service: "tengri-web".into(),
        identity: Some(p::platform_subject::Identity::Delegation(
            p::PlatformDelegationProof {
                delegation_id: created.delegation_id.clone(),
                credential: created.credential.clone(),
                proof: super::proof::tests::signed_proof(&created.credential, &body_hash).1,
            },
        )),
    });
    delegated.request_hash = body_hash.clone();
    assert_eq!(
        authorization::check(&database, &native, RELAY, delegated.clone())
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: Some(session(&humans[0])),
            delegation_id: created.delegation_id.clone(),
            proof_key_thumbprint: thumbprint,
        }),
    )
    .await
    .unwrap();
    assert!(
        authorization::check(&database, &native, RELAY, delegated.clone())
            .await
            .unwrap()
            .allowed
    );
    assert_eq!(
        authorization::check(&database, &native, RELAY, delegated.clone())
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let authority = listener.local_addr().unwrap();
    let ofz = super::service::Service::new(
        database.clone(),
        native.clone(),
        crate::sessions::Issuer::new("https://identity.invalid/realms/tengri".into()).unwrap(),
        super::providers::Providers::disabled(),
        super::result_store::ResultStore::disabled(),
    );
    let grpc = tokio::spawn(async move {
        let incoming =
            async_stream::stream! {loop{yield listener.accept().await.map(|(stream,_)|stream);}};
        tonic::transport::Server::builder()
            .add_service(tonic::service::interceptor::InterceptedService::new(
                p::platform_authorization_service_server::PlatformAuthorizationServiceServer::new(
                    ofz,
                )
                .max_decoding_message_size(512 * 1024),
                |mut r: Request<()>| {
                    r.extensions_mut()
                        .insert(crate::transport::Peer(RELAY.into()));
                    Ok(r)
                },
            ))
            .serve_with_incoming(incoming)
            .await
            .unwrap();
    });
    let channel = tonic::transport::Endpoint::from_shared(format!("http://{authority}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    let config_dir = std::path::PathBuf::from(std::env::var("OFZ_TEST_CA_FILE").unwrap())
        .parent()
        .unwrap()
        .to_owned();
    let token_file = config_dir.join("relay-token");
    std::fs::write(&token_file, "isolated-relay-kubernetes-credential").unwrap();
    let (kube_endpoint, requests, kube_task) = kubernetes_fixture(&config_dir, &namespace).await;
    let _config=relay::config::Config::parse(&serde_json::to_vec(&serde_json::json!({"version":1,"connectors":[{"type":"kubernetes","id":"galactic","endpoint":kube_endpoint,"ca_file":config_dir.join("ca.crt"),"token_file":token_file,"namespaces":[{"name":"fixture","uid":namespace}]}]})).unwrap()).unwrap();
    let adapter = relay::kubernetes::Kubernetes::new(
        "galactic".into(),
        kube_endpoint.clone(),
        config_dir.join("ca.crt").to_str().unwrap(),
        token_file.to_str().unwrap().into(),
        vec![
            relay::config::Namespace {
                name: "fixture".into(),
                uid: namespace.clone(),
            },
            relay::config::Namespace {
                name: "private-workspace".into(),
                uid: "33333333-3333-4333-8333-333333333333".into(),
            },
        ],
    )
    .unwrap();
    let clients =
        sdk::platform_authorization_service_client::PlatformAuthorizationServiceClient::new(
            channel.clone(),
        )
        .get_platform_configuration(platform_client::request(
            sdk::GetPlatformConfigurationRequest {},
        ))
        .await
        .unwrap()
        .into_inner();
    let operation = relay::registered::Operation {
        name: "read".into(),
        description: "Read a fixture account".into(),
        action: "fixture.status.read".into(),
        target: relay::registered::Target {
            name: "Fixture account".into(),
            kind: "kubernetes.namespace".into(),
            id: resource_id.clone(),
        },
        read_only: true,
        input_schema: serde_json::json!({"type":"object","properties":{},"additionalProperties":false}),
        result_recovery: None,
    };
    let python = std::process::Command::new("python3")
        .args(["-c", "import sys; print(sys.executable)"])
        .output()
        .unwrap();
    assert!(python.status.success());
    let python = String::from_utf8(python.stdout).unwrap().trim().to_owned();
    let cli = relay::cli::Cli::new(
        "fixture".into(),
        vec![relay::cli::CliOperation {
            operation: operation.clone(),
            process: relay::process::Profile {
                program: python.clone(),
                arguments: vec![
                    "-c".into(),
                    "import json,sys; json.load(sys.stdin); print(json.dumps('second adapter'))"
                        .into(),
                ],
                directory: config_dir.to_str().unwrap().into(),
                environment: Default::default(),
                secret_files: Default::default(),
            },
        }],
    )
    .unwrap();
    let http = relay::http::Http::new(
        "fixture-http".into(),
        &kube_endpoint,
        Some(config_dir.join("ca.crt").to_str().unwrap()),
        relay::credentials::Authentication::BearerFile {
            path: token_file.to_str().unwrap().into(),
        },
        vec![relay::http::HttpOperation {
            operation: operation.clone(),
            method: relay::http::Method::Get,
            path: "/fixture/status".into(),
        }],
    )
    .unwrap();
    let mutation_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let uncertain_mutation = UncertainMutation {
        operation: relay::registered::RegisteredOperation::new(relay::registered::Operation {
            read_only: false,
            ..operation.clone()
        })
        .unwrap(),
        calls: mutation_calls.clone(),
    };
    let mcp_script = config_dir.join("upstream-mcp.py");
    std::fs::write(
        &mcp_script,
        include_str!("../../../relay/tests/fixtures/mcp.py"),
    )
    .unwrap();
    let mcp_schema = config_dir.join("upstream-mcp-schema.json");
    std::fs::write(
        &mcp_schema,
        serde_json::to_vec(&operation.input_schema).unwrap(),
    )
    .unwrap();
    let mcp_calls = config_dir.join("upstream-mcp-calls.jsonl");
    let mcp = relay::mcp::Mcp::new(
        "fixture-mcp".into(),
        relay::mcp::Transport::Stdio {
            process: relay::process::Profile {
                program: python,
                arguments: vec![
                    mcp_script.to_str().unwrap().into(),
                    mcp_schema.to_str().unwrap().into(),
                    "normal".into(),
                    mcp_calls.to_str().unwrap().into(),
                ],
                directory: config_dir.to_str().unwrap().into(),
                environment: Default::default(),
                secret_files: Default::default(),
            },
        },
        vec![relay::mcp::McpOperation {
            relay_context: false,
            operation,
            tool: "fixture_read".into(),
            reconcile: None,
        }],
    )
    .unwrap();
    let relay = relay::service::Service::new(
        clients,
        vec![
            Box::new(adapter),
            Box::new(cli),
            Box::new(http),
            Box::new(mcp),
            Box::new(uncertain_mutation),
        ],
        channel,
    )
    .unwrap();
    let enrolled = relay.clone();
    let enrollment_refresh = tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(2));
        loop {
            interval.tick().await;
            enrolled.refresh_enrollment().await;
        }
    });
    use wire::relay_service_server::RelayService;
    for (client, peer, identity, expected) in [
        (
            "opencode",
            OPENCODE,
            sdk::platform_subject::Identity::WorkloadId(OPENCODE.into()),
            vec!["status"],
        ),
        (
            "tengri-web",
            policy::BFF_ID,
            sdk::platform_subject::Identity::Human(sdk::PlatformHumanSession {
                human_id: humans[0].0.clone(),
                session_id: humans[0].1.to_string(),
                origin: "https://proompteng.ai".into(),
            }),
            vec!["logs", "status"],
        ),
    ] {
        let mut request = platform_client::request(wire::ListOperationsRequest {
            subject: Some(sdk::PlatformSubject {
                client_service: client.into(),
                identity: Some(identity),
            }),
        });
        request
            .extensions_mut()
            .insert(platform_client::tls::Peer(peer.into()));
        let catalog = relay.list_operations(request).await.unwrap().into_inner();
        let mut operations: Vec<_> = catalog
            .operations
            .iter()
            .filter(|operation| operation.connector_id == "galactic")
            .map(|operation| operation.name.as_str())
            .collect();
        operations.sort();
        assert_eq!(operations, expected);
        for operation in &catalog.operations {
            assert_eq!(operation.targets.len(), 1);
            assert_eq!(
                operation.targets[0].resource.as_ref().unwrap().id,
                resource_id
            );
            assert!(
                !String::from_utf8_lossy(&operation.input_schema_json)
                    .contains("private-workspace")
            );
        }
    }
    assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 0);
    let payload = ExecutionPayload {
        operation_id: Uuid::new_v4().to_string(),
        client_service: "opencode".into(),
        connector_id: "galactic".into(),
        operation: "status".into(),
        arguments: serde_json::json!({"namespace":"fixture"}),
        binding: None,
        delegation_id: None,
        result_recovery: None,
    };
    let workload_body = serde_json::to_vec(&payload).unwrap();
    let mut invocation = platform_client::request(wire::ExecuteRequest {
        subject: Some(sdk::PlatformSubject {
            client_service: "opencode".into(),
            identity: Some(sdk::platform_subject::Identity::WorkloadId(OPENCODE.into())),
        }),
        body: workload_body.clone(),
    });
    invocation
        .extensions_mut()
        .insert(platform_client::tls::Peer(OPENCODE.into()));
    let response = relay.execute(invocation).await.unwrap().into_inner();
    let result_hash = Sha256::digest(&response.result).to_vec();
    let status = String::from_utf8(response.result).unwrap();
    assert!(status.contains("fixture-pod"));
    assert!(!status.contains("must-never-leave-status"));
    assert!(!response.execution_receipt_id.is_empty());
    let provider_requests = requests.load(std::sync::atomic::Ordering::SeqCst);
    let observed = relay
        .get_execution(workload_lookup(&workload_body, "opencode", OPENCODE))
        .await
        .unwrap()
        .into_inner();
    let execution = observed.execution.unwrap();
    assert_eq!(execution.operation_id, payload.operation_id);
    assert_eq!(execution.outcome, "succeeded");
    assert_eq!(
        execution.execution_receipt_id,
        response.execution_receipt_id
    );
    assert_eq!(execution.result_hash, result_hash);
    assert!(!observed.lookup_receipt_id.is_empty());
    let mut changed_bytes = workload_body.clone();
    changed_bytes.push(b'\n');
    assert_eq!(
        relay
            .get_execution(workload_lookup(&changed_bytes, "opencode", OPENCODE))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );
    assert_eq!(
        requests.load(std::sync::atomic::Ordering::SeqCst),
        provider_requests
    );

    for connector in ["fixture", "fixture-http", "fixture-mcp"] {
        let before = requests.load(std::sync::atomic::Ordering::SeqCst);
        let fixture_payload = ExecutionPayload {
            operation_id: Uuid::new_v4().to_string(),
            client_service: "fixture-client".into(),
            connector_id: connector.into(),
            operation: "read".into(),
            arguments: serde_json::json!({}),
            binding: None,
            delegation_id: None,
            result_recovery: None,
        };
        let fixture_body = serde_json::to_vec(&fixture_payload).unwrap();
        let mut fixture_request = platform_client::request(wire::ExecuteRequest {
            subject: Some(sdk::PlatformSubject {
                client_service: "fixture-client".into(),
                identity: Some(sdk::platform_subject::Identity::WorkloadId(
                    FIXTURE_FIRST.into(),
                )),
            }),
            body: fixture_body.clone(),
        });
        fixture_request
            .extensions_mut()
            .insert(platform_client::tls::Peer(FIXTURE_FIRST.into()));
        let fixture_output = relay.execute(fixture_request).await.unwrap().into_inner();
        if connector == "fixture-mcp" {
            let output: serde_json::Value = serde_json::from_slice(&fixture_output.result).unwrap();
            assert_eq!(output["content"][0]["text"], "{}");
            assert_eq!(
                std::fs::read_to_string(&mcp_calls).unwrap().lines().count(),
                1
            );
        } else {
            assert_eq!(
                serde_json::from_slice::<String>(&fixture_output.result).unwrap(),
                "second adapter"
            );
        }
        assert_eq!(
            relay
                .get_execution(workload_lookup(
                    &fixture_body,
                    "fixture-client",
                    FIXTURE_FIRST
                ))
                .await
                .unwrap()
                .into_inner()
                .execution
                .unwrap()
                .outcome,
            "succeeded"
        );
        assert_eq!(
            relay
                .get_execution(workload_lookup(
                    &fixture_body,
                    "fixture-client",
                    FIXTURE_SECOND
                ))
                .await
                .unwrap_err()
                .code(),
            Code::NotFound
        );
        assert_eq!(
            requests.load(std::sync::atomic::Ordering::SeqCst),
            before + usize::from(connector == "fixture-http")
        );
    }
    let uncertain_body = serde_json::to_vec(&ExecutionPayload {
        operation_id: Uuid::new_v4().to_string(),
        client_service: "fixture-client".into(),
        connector_id: "fixture-mutation".into(),
        operation: "read".into(),
        arguments: serde_json::json!({}),
        binding: None,
        delegation_id: None,
        result_recovery: None,
    })
    .unwrap();
    for _ in 0..2 {
        let mut request = platform_client::request(wire::ExecuteRequest {
            subject: Some(sdk::PlatformSubject {
                client_service: "fixture-client".into(),
                identity: Some(sdk::platform_subject::Identity::WorkloadId(
                    FIXTURE_FIRST.into(),
                )),
            }),
            body: uncertain_body.clone(),
        });
        request
            .extensions_mut()
            .insert(platform_client::tls::Peer(FIXTURE_FIRST.into()));
        assert!(relay.execute(request).await.is_err());
    }
    assert_eq!(mutation_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(
        relay
            .get_execution(workload_lookup(
                &uncertain_body,
                "fixture-client",
                FIXTURE_FIRST
            ))
            .await
            .unwrap()
            .into_inner()
            .execution
            .unwrap()
            .outcome,
        "started"
    );
    let mut payload = ExecutionPayload {
        operation_id: Uuid::new_v4().to_string(),
        client_service: "tengri-web".into(),
        connector_id: "galactic".into(),
        operation: "logs".into(),
        arguments: serde_json::json!({"namespace":"fixture","pod":"fixture-pod"}),
        binding: Some(sdk::PlatformBinding {
            service: "tengri".into(),
            id: workspace.to_string(),
            generation: epoch.to_string(),
        }),
        delegation_id: Some(created.delegation_id.clone()),
        result_recovery: None,
    };
    let body = serde_json::to_vec(&payload).unwrap();
    let proof = super::proof::tests::signed_proof(&created.credential, &Sha256::digest(&body)).1;
    let subject = sdk::PlatformSubject {
        client_service: "tengri-web".into(),
        identity: Some(sdk::platform_subject::Identity::Delegation(
            sdk::PlatformDelegationProof {
                delegation_id: created.delegation_id.clone(),
                credential: created.credential.clone(),
                proof,
            },
        )),
    };
    let mut invocation = platform_client::request(wire::ExecuteRequest {
        subject: Some(subject),
        body,
    });
    invocation
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    let response = relay.execute(invocation).await.unwrap().into_inner();
    assert_eq!(response.result, b"fixture log line\n");
    assert!(response.content_type.starts_with("text/plain"));
    {
        let owner = admin.clone();
        let database = database.clone();
        let native = native.clone();
        let human = session(&humans[0]);
        let administrator = administrators[0].clone();
        let runtime = super::providers::integration::Runtime {
            delegation_id: created.delegation_id.clone(),
            credential: created.credential.clone(),
            binding: payload.binding.clone().unwrap(),
        };
        tokio::spawn(async move {
            super::providers::integration::qualify(
                &owner,
                &database,
                &native,
                human,
                administrator,
                runtime,
            )
            .await;
        })
        .await
        .unwrap();
    }
    super::recovery_integration::spawn(
        admin.clone(),
        database.clone(),
        native.clone(),
        humans.clone(),
        administrators.clone(),
    )
    .await
    .unwrap();
    let completed_payload = payload.clone();
    let lookup = delegated_lookup(&completed_payload, &created);
    let reused = lookup.get_ref().clone();
    let observed = relay.get_execution(lookup).await.unwrap().into_inner();
    let observed = observed.execution.unwrap();
    assert_eq!(observed.outcome, "succeeded");
    assert_eq!(observed.execution_receipt_id, response.execution_receipt_id);
    let mut replay = platform_client::request(reused);
    replay
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    assert_eq!(
        relay.get_execution(replay).await.unwrap_err().code(),
        Code::Unauthenticated
    );
    let mut wrong_purpose = delegated_lookup(&completed_payload, &created);
    wrong_purpose.get_mut().subject = delegated_request(&completed_payload, &created.credential)
        .into_inner()
        .subject;
    assert_eq!(
        relay.get_execution(wrong_purpose).await.unwrap_err().code(),
        Code::Unauthenticated
    );
    let log_permission = Relationship::new(
        "kubernetes_namespace",
        &resource_id,
        "log_reader",
        "human",
        &humans[0].0,
    );
    for allowed in [true, false, true] {
        native
            .apply(
                &Uuid::new_v4().to_string(),
                database.state().await.unwrap().version,
                &[if allowed {
                    Update::touch(log_permission.clone())
                } else {
                    Update::delete(log_permission.clone())
                }],
            )
            .await
            .unwrap();
        connection
            .execute("UPDATE ofz.platform_state SET version=version+1", &[])
            .await
            .unwrap();
        let snapshot = connections::list(
            &database,
            &native,
            policy::BFF_ID,
            p::ListPlatformConnectionsRequest {
                issuer: create.issuer.clone(),
                client_service: create.client_service.clone(),
                binding: create.binding.clone(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            snapshot
                .connections
                .iter()
                .find(|connection| connection.id == create.connection_id)
                .unwrap()
                .credential_active,
            allowed
        );
        assert_eq!(
            snapshot.available_scopes.iter().any(|scope| scope
                .resource
                .as_ref()
                .is_some_and(|resource| resource.id == resource_id)
                && scope
                    .actions
                    .iter()
                    .any(|action| action == "kubernetes.logs.read")),
            allowed
        );
    }
    let before_denials = requests.load(std::sync::atomic::Ordering::SeqCst);
    connection
        .execute(
            "UPDATE ofz.platform_delegations SET expires_at_ms=ofz.now_ms()-1 WHERE id=$1",
            &[&Uuid::parse_str(&created.delegation_id).unwrap()],
        )
        .await
        .unwrap();
    payload.operation_id = Uuid::new_v4().to_string();
    let expired = relay
        .execute(delegated_request(&payload, &created.credential))
        .await
        .unwrap_err();
    assert_eq!(expired.code(), Code::Unauthenticated, "{expired}");
    assert_eq!(
        relay
            .get_execution(delegated_lookup(&completed_payload, &created))
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    connection
        .execute(
            "UPDATE ofz.platform_delegations SET expires_at_ms=$1 WHERE id=$2",
            &[
                &(create.expires_at_unix_ms as i64),
                &Uuid::parse_str(&created.delegation_id).unwrap(),
            ],
        )
        .await
        .unwrap();
    connection
        .execute(
            "UPDATE ofz.workspaces SET running=false WHERE uid=$1",
            &[&workspace],
        )
        .await
        .unwrap();
    payload.operation_id = Uuid::new_v4().to_string();
    assert_eq!(
        relay
            .execute(delegated_request(&payload, &created.credential))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    assert_eq!(
        relay
            .get_execution(delegated_lookup(&completed_payload, &created))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    connection
        .execute(
            "UPDATE ofz.workspaces SET running=true WHERE uid=$1",
            &[&workspace],
        )
        .await
        .unwrap();
    assert_eq!(
        requests.load(std::sync::atomic::Ordering::SeqCst),
        before_denials
    );
    let mut denied = payload.clone();
    denied.operation_id = Uuid::new_v4().to_string();
    denied.arguments = serde_json::json!({"namespace":"fixture","pod":"denied"});
    let provider_error = relay
        .execute(delegated_request(&denied, &created.credential))
        .await
        .unwrap_err();
    assert_eq!(provider_error.code(), Code::PermissionDenied);
    assert!(!provider_error.message().contains("PRIVATE_PROVIDER_ERROR"));
    assert_eq!(connection.query_one("SELECT count(*) FROM ofz.platform_executions WHERE operation_id=$1 AND outcome='failed' AND upstream_status=403",&[&Uuid::parse_str(&denied.operation_id).unwrap()]).await.unwrap().get::<_,i64>(0),1);
    enrollment_refresh.abort();
    assert!(enrollment_refresh.await.unwrap_err().is_cancelled());
    let before = requests.load(std::sync::atomic::Ordering::SeqCst);
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Revoke(p::RevokePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: Some(session(&humans[0])),
            delegation_id: created.delegation_id.clone(),
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;
    assert_eq!(
        relay
            .get_execution(delegated_lookup(&completed_payload, &created))
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    payload.operation_id = Uuid::new_v4().to_string();
    let body = serde_json::to_vec(&payload).unwrap();
    let mut invocation = platform_client::request(wire::ExecuteRequest {
        subject: Some(sdk::PlatformSubject {
            client_service: "tengri-web".into(),
            identity: Some(sdk::platform_subject::Identity::Delegation(
                sdk::PlatformDelegationProof {
                    delegation_id: created.delegation_id,
                    credential: created.credential.clone(),
                    proof: super::proof::tests::signed_proof(
                        &created.credential,
                        &Sha256::digest(&body),
                    )
                    .1,
                },
            )),
        }),
        body,
    });
    invocation
        .extensions_mut()
        .insert(platform_client::tls::Peer(policy::BFF_ID.into()));
    assert_eq!(
        relay.execute(invocation).await.unwrap_err().code(),
        Code::Unauthenticated
    );
    let mut renewal = create.clone();
    renewal.operation_id = Uuid::new_v4().to_string();
    renewal.expires_at_unix_ms = database.state().await.unwrap().now_ms + 60_000;
    let renewed = mutations::execute(&database, &native, policy::BFF_ID, Command::Create(renewal))
        .await
        .unwrap();
    relay.refresh_enrollment().await;
    let inactive = relay
        .get_execution(delegated_lookup(&completed_payload, &renewed))
        .await
        .unwrap_err();
    assert_eq!(inactive.code(), Code::Unauthenticated, "{inactive}");
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: Some(session(&humans[0])),
            delegation_id: renewed.delegation_id.clone(),
            proof_key_thumbprint: create.proof_key_thumbprint.clone(),
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;
    let recovered = relay
        .get_execution(delegated_lookup(&completed_payload, &renewed))
        .await
        .unwrap()
        .into_inner()
        .execution
        .unwrap();
    assert_eq!(
        recovered.execution_receipt_id,
        observed.execution_receipt_id
    );
    assert_eq!(
        recovered.authorization_receipt_id,
        observed.authorization_receipt_id
    );
    acknowledge_fixture_archive(&admin).await;
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms()-600000 WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    let revoked = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::RevokeConnection(p::RevokePlatformConnectionRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: create.issuer.clone(),
            client_service: create.client_service.clone(),
            connection_id: create.connection_id.clone(),
        }),
    )
    .await
    .unwrap();
    assert!(revoked.version > renewed.version);
    relay.refresh_enrollment().await;
    connection
        .execute(
            "UPDATE ofz.sessions SET mfa_at_ms=ofz.now_ms() WHERE id=$1",
            &[&Uuid::parse_str(&humans[0].1).unwrap()],
        )
        .await
        .unwrap();
    assert_eq!(
        relay
            .get_execution(delegated_lookup(&completed_payload, &renewed))
            .await
            .unwrap_err()
            .code(),
        Code::Unauthenticated
    );
    let stale = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::PutConnection(intent.clone()),
    )
    .await
    .unwrap();
    assert_eq!(
        stale.decision.audit_receipt_id,
        saved.decision.audit_receipt_id
    );
    assert!(
        !connection
            .query_one(
                "SELECT enabled FROM ofz.platform_connections WHERE id=$1",
                &[&Uuid::parse_str(&create.connection_id).unwrap()]
            )
            .await
            .unwrap()
            .get::<_, bool>(0)
    );
    let mut forbidden_renewal = create.clone();
    forbidden_renewal.operation_id = Uuid::new_v4().to_string();
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::Create(forbidden_renewal.clone())
        )
        .await
        .unwrap_err()
        .code(),
        Code::FailedPrecondition
    );
    let mut stale_intent = intent.clone();
    stale_intent.operation_id = Uuid::new_v4().to_string();
    stale_intent.expected_version = 1;
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::PutConnection(stale_intent)
        )
        .await
        .unwrap_err()
        .code(),
        Code::Aborted
    );
    let next_epoch = Uuid::new_v4();
    connection
        .execute(
            "UPDATE ofz.workspaces SET runtime_epoch=$2 WHERE uid=$1",
            &[&workspace, &next_epoch],
        )
        .await
        .unwrap();
    let next_binding = p::PlatformBinding {
        service: "tengri".into(),
        id: workspace.to_string(),
        generation: next_epoch.to_string(),
    };
    let lookup_binding = Some(sdk::PlatformBinding {
        service: next_binding.service.clone(),
        id: next_binding.id.clone(),
        generation: next_binding.generation.clone(),
    });
    let mut enabled_intent = intent.clone();
    enabled_intent.operation_id = Uuid::new_v4().to_string();
    enabled_intent.expected_version = 2;
    enabled_intent.binding = Some(next_binding.clone());
    let enabled = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::PutConnection(enabled_intent.clone()),
    )
    .await
    .unwrap();
    assert!(enabled.version > revoked.version);
    forbidden_renewal.operation_id = Uuid::new_v4().to_string();
    assert_eq!(
        mutations::execute(
            &database,
            &native,
            policy::BFF_ID,
            Command::Create(forbidden_renewal)
        )
        .await
        .unwrap_err()
        .code(),
        Code::FailedPrecondition
    );
    let mut fresh = create.clone();
    fresh.operation_id = Uuid::new_v4().to_string();
    fresh.expected_connection_version = 3;
    fresh.binding = Some(next_binding.clone());
    fresh.expires_at_unix_ms = database.state().await.unwrap().now_ms + 900_000;
    let mut excessive = fresh.clone();
    excessive.operation_id = Uuid::new_v4().to_string();
    excessive.actions.push("kubernetes.events.read".into());
    let exceeded = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Create(excessive),
    )
    .await
    .unwrap_err();
    assert_eq!(exceeded.code(), Code::PermissionDenied);
    assert!(
        exceeded
            .message()
            .contains("scope differs from saved connection")
    );
    let rebound = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Create(fresh.clone()),
    )
    .await
    .unwrap();
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: create.issuer.clone(),
            delegation_id: rebound.delegation_id.clone(),
            proof_key_thumbprint: create.proof_key_thumbprint.clone(),
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;
    assert_eq!(
        relay
            .get_execution(delegated_lookup(&completed_payload, &rebound))
            .await
            .unwrap_err()
            .code(),
        Code::PermissionDenied
    );
    let after_runtime = relay
        .get_execution(delegated_lookup_binding(
            &completed_payload,
            &rebound,
            lookup_binding.clone(),
        ))
        .await
        .unwrap()
        .into_inner()
        .execution
        .unwrap();
    assert_eq!(
        after_runtime.execution_receipt_id,
        observed.execution_receipt_id
    );
    let other_list = connections::list(
        &database,
        &native,
        policy::BFF_ID,
        p::ListPlatformConnectionsRequest {
            issuer: Some(session(&humans[1])),
            client_service: create.client_service.clone(),
            binding: Some(next_binding.clone()),
        },
    )
    .await
    .unwrap();
    assert!(other_list.connections.is_empty());
    acknowledge_fixture_archive(&admin).await;
    mutations::execute(
        &database,
        &native,
        ADMIN,
        Command::Relationships(p::WritePolicyRelationshipsRequest {
            workspace_id: crate::registry::configured().unwrap().workspaces[0]
                .id
                .clone(),
            operation_id: Uuid::new_v4().to_string(),
            administrator: Some(administrators[1].clone()),
            expected_policy_version: database.state().await.unwrap().version,
            relationships: ["status_reader", "log_reader"]
                .into_iter()
                .map(|relation| p::PolicyRelationship {
                    resource: Some(resource(&resource_id)),
                    relation: relation.into(),
                    subject_kind: "human".into(),
                    subject_id: humans[1].0.clone(),
                    enabled: true,
                })
                .collect(),
            reason: "Fixture access for ownership transfer".into(),
        }),
    )
    .await
    .unwrap();
    let version = database.state().await.unwrap().version;
    native
        .apply(
            &Uuid::new_v4().to_string(),
            version,
            &[
                Update::delete(Relationship::new(
                    "workspace",
                    &workspace.to_string(),
                    "owner",
                    "human",
                    &humans[0].0,
                )),
                Update::touch(Relationship::new(
                    "workspace",
                    &workspace.to_string(),
                    "owner",
                    "human",
                    &humans[1].0,
                )),
            ],
        )
        .await
        .unwrap();
    connection
        .execute(
            "UPDATE ofz.workspaces SET owner_id=$2 WHERE uid=$1",
            &[&workspace, &humans[1].0],
        )
        .await
        .unwrap();
    connection
        .execute("UPDATE ofz.platform_state SET version=version+1", &[])
        .await
        .unwrap();
    let mut other_intent = enabled_intent;
    other_intent.operation_id = Uuid::new_v4().to_string();
    other_intent.issuer = Some(session(&humans[1]));
    other_intent.connection_id = Uuid::new_v4().to_string();
    other_intent.expected_version = 0;
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::PutConnection(other_intent.clone()),
    )
    .await
    .unwrap();
    let mut other_credential = fresh;
    other_credential.operation_id = Uuid::new_v4().to_string();
    other_credential.issuer = other_intent.issuer.clone();
    other_credential.connection_id = other_intent.connection_id;
    other_credential.expected_connection_version = 1;
    let other = mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Create(other_credential),
    )
    .await
    .unwrap();
    mutations::execute(
        &database,
        &native,
        policy::BFF_ID,
        Command::Activate(p::ActivatePlatformDelegationRequest {
            operation_id: Uuid::new_v4().to_string(),
            issuer: other_intent.issuer,
            delegation_id: other.delegation_id.clone(),
            proof_key_thumbprint: create.proof_key_thumbprint.clone(),
        }),
    )
    .await
    .unwrap();
    relay.refresh_enrollment().await;
    assert_eq!(
        relay
            .get_execution(delegated_lookup_binding(
                &completed_payload,
                &other,
                lookup_binding
            ))
            .await
            .unwrap_err()
            .code(),
        Code::NotFound
    );
    assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), before);
    agent_provider_authorization(&admin, &database, &native, &humans, &administrators[1]).await;
    acknowledge_fixture_archive(&admin).await;
    assert!(
        connection
            .query_one(
                "SELECT count(*) FROM ofz.platform_executions WHERE outcome='succeeded'",
                &[]
            )
            .await
            .unwrap()
            .get::<_, i64>(0)
            >= 2
    );
    grpc.abort();
    kube_task.abort();
}

fn agent_provider_authorization<'a>(
    owner: &'a crate::store::Database,
    database: &'a crate::store::Database,
    native: &'a crate::native::Native,
    humans: &'a [(String, String)],
    administrator: &'a p::PlatformHumanSession,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + 'a>> {
    Box::pin(async move {
        let req = |stage: p::AgentProviderStage, action: &str| p::AuthorizeAgentProviderRequest {
            operation_id: Uuid::new_v4().to_string(),
            stage: stage as i32,
            action: action.into(),
            namespace: "agents".into(),
            provider_resource_id: "agents/agy-ultra".into(),
            provider_account: "personal-google-ai".into(),
            ..Default::default()
        };
        let principal = |name: &str| {
            Some(p::AgentProviderPrincipal {
                issuer_namespace: "kubernetes".into(),
                principal: name.into(),
            })
        };
        const ADMISSION: &str = "spiffe://proompteng.ai/ns/agents/sa/agents-provider-admission";
        const CONTROLLERS: &str = "spiffe://proompteng.ai/ns/agents/sa/agents-sa";
        const SWARM: &str = "spiffe://proompteng.ai/ns/agents/sa/agents-swarm";
        const PROVIDER: &str = "agents/agy-ultra";

        let owner_human = &humans[0].0;
        let user_only_human = &humans[1].0;
        let outsider_human = &humans[2].0;

        // 1. Bind verified external Kubernetes principals via platform-admin with fresh MFA.
        for (name, human_id) in [
            ("oidc:owner", owner_human),
            ("oidc:user-only", user_only_human),
            ("oidc:outsider", outsider_human),
        ] {
            let bound = agent_providers::put_principal_binding(
                database,
                native,
                ADMIN,
                p::PutPrincipalBindingRequest {
                    operation_id: Uuid::new_v4().to_string(),
                    administrator: Some(administrator.clone()),
                    issuer_namespace: "kubernetes".into(),
                    principal: name.into(),
                    human_id: human_id.clone(),
                    enabled: true,
                    reason: "fixture principal binding".into(),
                },
            )
            .await
            .unwrap();
            assert!(bound.decision.unwrap().allowed);
        }

        // Reserved control-plane SAs can never be bound as human principals.
        assert_eq!(
            agent_providers::put_principal_binding(
                database,
                native,
                ADMIN,
                p::PutPrincipalBindingRequest {
                    operation_id: Uuid::new_v4().to_string(),
                    administrator: Some(administrator.clone()),
                    issuer_namespace: "kubernetes".into(),
                    principal: "system:serviceaccount:agents:agents-sa".into(),
                    human_id: owner_human.clone(),
                    enabled: true,
                    reason: "must fail".into(),
                },
            )
            .await
            .unwrap_err()
            .code(),
            Code::InvalidArgument
        );

        let listed_bindings = agent_providers::list_principal_bindings(
            database,
            native,
            ADMIN,
            p::ListPrincipalBindingsRequest {
                administrator: Some(administrator.clone()),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            listed_bindings
                .bindings
                .iter()
                .map(|binding| (
                    binding.issuer_namespace.as_str(),
                    binding.principal.as_str(),
                    binding.human_id.as_str(),
                    binding.enabled,
                ))
                .collect::<Vec<_>>(),
            vec![
                ("kubernetes", "oidc:outsider", outsider_human.as_str(), true),
                ("kubernetes", "oidc:owner", owner_human.as_str(), true),
                (
                    "kubernetes",
                    "oidc:user-only",
                    user_only_human.as_str(),
                    true,
                ),
            ]
        );
        assert_eq!(
            agent_providers::list_principal_bindings(
                database,
                native,
                OPENCODE,
                p::ListPrincipalBindingsRequest {
                    administrator: Some(administrator.clone()),
                },
            )
            .await
            .unwrap_err()
            .code(),
            Code::PermissionDenied
        );

        let workspace_id = crate::registry::configured().unwrap().workspaces[0]
            .id
            .clone();
        let provider_resource = p::PlatformResource {
            kind: "agents.provider".into(),
            id: PROVIDER.into(),
            target: String::new(),
        };
        let written = Box::pin(mutations::execute(
            database,
            native,
            ADMIN,
            Command::Relationships(p::WritePolicyRelationshipsRequest {
                operation_id: Uuid::new_v4().to_string(),
                administrator: Some(administrator.clone()),
                expected_policy_version: database.state().await.unwrap().version,
                workspace_id: workspace_id.clone(),
                reason: "Stage 1 reviewed owner provider grants".into(),
                relationships: vec![
                    p::PolicyRelationship {
                        resource: Some(provider_resource.clone()),
                        relation: "user".into(),
                        subject_kind: "human".into(),
                        subject_id: owner_human.clone(),
                        enabled: true,
                    },
                    p::PolicyRelationship {
                        resource: Some(provider_resource.clone()),
                        relation: "delegator".into(),
                        subject_kind: "human".into(),
                        subject_id: owner_human.clone(),
                        enabled: true,
                    },
                    p::PolicyRelationship {
                        resource: Some(provider_resource.clone()),
                        relation: "interactive_user".into(),
                        subject_kind: "human".into(),
                        subject_id: owner_human.clone(),
                        enabled: true,
                    },
                    p::PolicyRelationship {
                        resource: Some(provider_resource.clone()),
                        relation: "administrator".into(),
                        subject_kind: "human".into(),
                        subject_id: owner_human.clone(),
                        enabled: true,
                    },
                    p::PolicyRelationship {
                        resource: Some(provider_resource.clone()),
                        relation: "user".into(),
                        subject_kind: "human".into(),
                        subject_id: user_only_human.clone(),
                        enabled: true,
                    },
                ],
            }),
        ))
        .await
        .unwrap();
        assert!(written.decision.allowed);

        let tengri_client = crate::registry::configured()
            .unwrap()
            .by_id("tengri-web")
            .unwrap();
        let discovered = super::discovery::scopes(native, tengri_client, "human", owner_human)
            .await
            .unwrap();
        assert!(
            !discovered.iter().any(|scope| {
                scope
                    .resource
                    .as_ref()
                    .is_some_and(|res| res.kind == "agents.provider")
            }),
            "agents.provider must remain isolated from Relay connector discovery"
        );
        let requestable = super::requests::requestable(native, tengri_client, owner_human)
            .await
            .unwrap();
        assert!(
            !requestable.iter().any(|scope| {
                scope
                    .resource
                    .as_ref()
                    .is_some_and(|res| res.kind == "agents.provider")
            }),
            "agents.provider must remain non-requestable via self-service access requests"
        );
        assert_eq!(
            connections::scope_authority(
                database,
                native,
                tengri_client,
                &["agents.provider.use".into()],
                std::slice::from_ref(&provider_resource),
                None,
                owner_human,
            )
            .await
            .unwrap_err()
            .code(),
            Code::PermissionDenied
        );
        let _ = owner;

        // 2. Standalone AgentRun with arbitrary non-agy-ultra name: dry-run authorizes without creating a grant,
        // and live admission creates a UID-bound grant that succeeds end-to-end.
        let dry_run_uid = Uuid::new_v4().to_string();
        let mut r = req(p::AgentProviderStage::RunAdmission, "create");
        r.resource_name = "dryrun-standalone-run".into();
        r.resource_uid = dry_run_uid.clone();
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        r.principal = principal("oidc:owner");
        r.dry_run = true;
        let standalone_dry_run = agent_providers::authorize(database, native, ADMISSION, r)
            .await
            .unwrap();
        assert!(standalone_dry_run.decision.unwrap().allowed);
        assert!(standalone_dry_run.grant_id.is_empty());

        let mut r = req(p::AgentProviderStage::LaunchRecheck, "launch");
        r.run_name = "dryrun-standalone-run".into();
        r.run_uid = dry_run_uid;
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        assert!(
            !agent_providers::authorize(database, native, CONTROLLERS, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        let standalone_uid = Uuid::new_v4().to_string();
        let mut r = req(p::AgentProviderStage::RunAdmission, "create");
        r.resource_name = "arbitrary-standalone-run".into();
        r.resource_uid = standalone_uid.clone();
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        r.principal = principal("oidc:owner");
        let standalone_admit = agent_providers::authorize(database, native, ADMISSION, r)
            .await
            .unwrap();
        assert!(standalone_admit.decision.unwrap().allowed);
        assert!(!standalone_admit.grant_id.is_empty());

        let mut r = req(p::AgentProviderStage::LaunchRecheck, "launch");
        r.run_name = "arbitrary-standalone-run".into();
        r.run_uid = standalone_uid.clone();
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        let standalone_launch = agent_providers::authorize(database, native, CONTROLLERS, r)
            .await
            .unwrap();
        assert!(standalone_launch.decision.unwrap().allowed);
        assert!(!standalone_launch.lease_id.is_empty());

        let mut r = req(p::AgentProviderStage::JobAdmission, "launch");
        r.resource_name = "arbitrary-standalone-run-job".into();
        r.run_name = "arbitrary-standalone-run".into();
        r.run_uid = standalone_uid.clone();
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        r.lease_id = standalone_launch.lease_id.clone();
        assert!(
            agent_providers::authorize(database, native, ADMISSION, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // Wrong model fails closed at launch recheck.
        let mut r = req(p::AgentProviderStage::LaunchRecheck, "launch");
        r.run_name = "arbitrary-standalone-run".into();
        r.run_uid = standalone_uid.clone();
        r.agent_ref = "agy-ultra".into();
        r.model = "unauthorized-model".into();
        assert!(
            !agent_providers::authorize(database, native, CONTROLLERS, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // Unauthorized principal denied even with agy-ultra- name.
        let mut r = req(p::AgentProviderStage::RunAdmission, "create");
        r.resource_name = "agy-ultra-forged-name".into();
        r.resource_uid = Uuid::new_v4().to_string();
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        r.principal = principal("oidc:outsider");
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // Shared controller SA cannot assert human authority or invoke admission stages.
        let mut r = req(p::AgentProviderStage::RunAdmission, "create");
        r.resource_name = "agy-ultra-controller-run".into();
        r.resource_uid = Uuid::new_v4().to_string();
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        r.principal = principal("system:serviceaccount:agents:agents-sa");
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        let mut r = req(p::AgentProviderStage::RunAdmission, "create");
        r.resource_name = "direct-controller".into();
        r.resource_uid = Uuid::new_v4().to_string();
        r.agent_ref = "agy-ultra".into();
        assert_eq!(
            agent_providers::authorize(database, native, CONTROLLERS, r)
                .await
                .unwrap_err()
                .code(),
            Code::PermissionDenied
        );

        // 3. Swarm delegation: user-only denied; owner with delegate succeeds.
        let mut r = req(p::AgentProviderStage::SwarmAdmission, "create");
        r.resource_name = "user-only-swarm".into();
        r.resource_uid = Uuid::new_v4().to_string();
        r.principal = principal("oidc:user-only");
        r.swarm_scopes = vec![p::AgentProviderScope {
            provider_resource_id: PROVIDER.into(),
            provider_account: "personal-google-ai".into(),
            allowed_agents: vec!["agy-ultra".into()],
            allowed_models: vec!["gemini-4-neon".into()],
        }];
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        let swarm_uid = Uuid::new_v4().to_string();
        let mut r = req(p::AgentProviderStage::SwarmAdmission, "create");
        r.resource_name = "owner-ultra-swarm".into();
        r.resource_uid = swarm_uid.clone();
        r.principal = principal("oidc:owner");
        r.swarm_scopes = vec![p::AgentProviderScope {
            provider_resource_id: PROVIDER.into(),
            provider_account: "personal-google-ai".into(),
            allowed_agents: vec!["agy-ultra".into()],
            allowed_models: vec!["gemini-4-neon".into(), "gemini-4-neon-fast".into()],
        }];
        let swarm_admit = agent_providers::authorize(database, native, ADMISSION, r)
            .await
            .unwrap();
        assert!(swarm_admit.decision.unwrap().allowed);
        let swarm_grant_id = swarm_admit.grant_id.clone();

        let member_nonce = Uuid::new_v4().to_string();
        let member_run_name = "swarm-deadbeef0001-1";
        let mut r = req(p::AgentProviderStage::SwarmAction, "create");
        r.swarm_name = "owner-ultra-swarm".into();
        r.swarm_uid = swarm_uid.clone();
        r.member_name = "coordinator".into();
        r.run_name = member_run_name.into();
        r.run_nonce = member_nonce.clone();
        r.attempt = 1;
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        let member_lease = agent_providers::authorize(database, native, CONTROLLERS, r)
            .await
            .unwrap();
        assert!(member_lease.decision.unwrap().allowed);

        let member_run_uid = Uuid::new_v4().to_string();
        let mut r = req(p::AgentProviderStage::RunAdmission, "create");
        r.resource_name = member_run_name.into();
        r.resource_uid = member_run_uid.clone();
        r.swarm_uid = swarm_uid.clone();
        r.member_name = "coordinator".into();
        r.run_nonce = member_nonce.clone();
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        r.lease_id = member_lease.lease_id.clone();
        assert!(
            agent_providers::authorize(database, native, ADMISSION, r.clone())
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // Replaying the same lease for a different AgentRun UID is denied.
        r.operation_id = Uuid::new_v4().to_string();
        r.resource_uid = Uuid::new_v4().to_string();
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        let mut r = req(p::AgentProviderStage::LaunchRecheck, "launch");
        r.swarm_uid = swarm_uid.clone();
        r.member_name = "coordinator".into();
        r.run_name = member_run_name.into();
        r.run_uid = member_run_uid.clone();
        r.run_nonce = member_nonce.clone();
        r.attempt = 1;
        r.agent_ref = "agy-ultra".into();
        r.model = "gemini-4-neon".into();
        r.lease_id = member_lease.lease_id.clone();
        let member_launch = agent_providers::authorize(database, native, CONTROLLERS, r.clone())
            .await
            .unwrap();
        assert!(member_launch.decision.unwrap().allowed);

        let mut job_req = req(p::AgentProviderStage::JobAdmission, "launch");
        job_req.resource_name = "swarm-deadbeef0001-1-job".into();
        job_req.swarm_uid = swarm_uid.clone();
        job_req.member_name = "coordinator".into();
        job_req.run_name = member_run_name.into();
        job_req.run_uid = member_run_uid.clone();
        job_req.agent_ref = "agy-ultra".into();
        job_req.model = "gemini-4-neon".into();
        job_req.lease_id = member_launch.lease_id.clone();
        assert!(
            agent_providers::authorize(database, native, ADMISSION, job_req.clone())
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // Runner add/model within ceiling succeeds; unlisted model and non-owner operator denied.
        let mut act = req(p::AgentProviderStage::SwarmAction, "add");
        act.swarm_name = "owner-ultra-swarm".into();
        act.swarm_uid = swarm_uid.clone();
        act.member_name = "helper-1".into();
        act.agent_ref = "agy-ultra".into();
        act.model = "gemini-4-neon-fast".into();
        act.actor_member_name = "coordinator".into();
        act.actor_run_uid = member_run_uid.clone();
        assert!(
            agent_providers::authorize(database, native, SWARM, act.clone())
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        act.operation_id = Uuid::new_v4().to_string();
        act.action = "model".into();
        act.model = "unapproved-model".into();
        assert!(
            !agent_providers::authorize(database, native, SWARM, act)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        let mut board_req = req(p::AgentProviderStage::SwarmAction, "board");
        board_req.swarm_name = "owner-ultra-swarm".into();
        board_req.swarm_uid = swarm_uid.clone();
        board_req.principal = principal("oidc:user-only");
        assert!(
            !agent_providers::authorize(database, native, SWARM, board_req)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // 4. Interactive pod access isolates interactive_user from plain user.
        let mut exec_req = req(p::AgentProviderStage::InteractiveAccess, "interactive");
        exec_req.resource_name = "swarm-deadbeef0001-1-job-xyz".into();
        exec_req.principal = principal("oidc:owner");
        assert!(
            agent_providers::authorize(database, native, ADMISSION, exec_req.clone())
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );
        exec_req.operation_id = Uuid::new_v4().to_string();
        exec_req.principal = principal("oidc:user-only");
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, exec_req)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // 4b. Least-privilege originating owners can delete their own AgentRuns and Swarms
        // without interactive_user or administrator, while non-owner users are denied.
        let user_only_run_uid = Uuid::new_v4().to_string();
        let mut user_only_run = req(p::AgentProviderStage::RunAdmission, "create");
        user_only_run.resource_name = "user-only-standalone-run".into();
        user_only_run.resource_uid = user_only_run_uid.clone();
        user_only_run.agent_ref = "agy-ultra".into();
        user_only_run.model = "gemini-4-neon".into();
        user_only_run.principal = principal("oidc:user-only");
        assert!(
            agent_providers::authorize(database, native, ADMISSION, user_only_run)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );
        let mut del_own_run = req(p::AgentProviderStage::RunAdmission, "delete");
        del_own_run.resource_name = "user-only-standalone-run".into();
        del_own_run.resource_uid = user_only_run_uid;
        del_own_run.agent_ref = "agy-ultra".into();
        del_own_run.principal = principal("oidc:user-only");
        assert!(
            agent_providers::authorize(database, native, ADMISSION, del_own_run)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );
        let mut del_other_run = req(p::AgentProviderStage::RunAdmission, "delete");
        del_other_run.resource_name = "arbitrary-standalone-run".into();
        del_other_run.resource_uid = standalone_uid.clone();
        del_other_run.agent_ref = "agy-ultra".into();
        del_other_run.principal = principal("oidc:user-only");
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, del_other_run)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );
        let mut del_swarm = req(p::AgentProviderStage::SwarmAdmission, "delete");
        del_swarm.resource_name = "owner-ultra-swarm".into();
        del_swarm.resource_uid = swarm_uid.clone();
        del_swarm.swarm_scopes = vec![p::AgentProviderScope {
            provider_resource_id: PROVIDER.into(),
            provider_account: "personal-google-ai".into(),
            allowed_agents: vec!["agy-ultra".into()],
            allowed_models: vec!["gemini-4-neon".into()],
        }];
        del_swarm.principal = principal("oidc:user-only");
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, del_swarm.clone())
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );
        del_swarm.operation_id = Uuid::new_v4().to_string();
        del_swarm.principal = principal("oidc:owner");
        assert!(
            agent_providers::authorize(database, native, ADMISSION, del_swarm)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // 5. Revoking Swarm grant cascades to all leases immediately.
        let revoked = agent_providers::revoke(
            database,
            native,
            ADMIN,
            p::RevokeAgentProviderGrantRequest {
                operation_id: Uuid::new_v4().to_string(),
                administrator: Some(administrator.clone()),
                grant_id: swarm_grant_id,
                reason: "fixture revocation".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(revoked.decision.unwrap().allowed);
        assert_eq!(revoked.revoked_grants, 1);
        assert!(revoked.revoked_leases >= 2);

        r.operation_id = Uuid::new_v4().to_string();
        assert!(
            !agent_providers::authorize(database, native, CONTROLLERS, r)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );
        job_req.operation_id = Uuid::new_v4().to_string();
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, job_req)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // 6. Live SpiceDB permission removal via reviewed admin policy write revokes standalone launch recheck immediately.
        let revoked_policy = Box::pin(mutations::execute(
            database,
            native,
            ADMIN,
            Command::Relationships(p::WritePolicyRelationshipsRequest {
                operation_id: Uuid::new_v4().to_string(),
                administrator: Some(administrator.clone()),
                expected_policy_version: database.state().await.unwrap().version,
                workspace_id: workspace_id.clone(),
                reason: "revoke provider use in fixture".into(),
                relationships: vec![p::PolicyRelationship {
                    resource: Some(provider_resource.clone()),
                    relation: "user".into(),
                    subject_kind: "human".into(),
                    subject_id: owner_human.clone(),
                    enabled: false,
                }],
            }),
        ))
        .await
        .unwrap();
        assert!(revoked_policy.decision.allowed);
        let mut recheck = req(p::AgentProviderStage::LaunchRecheck, "launch");
        recheck.run_name = "arbitrary-standalone-run".into();
        recheck.run_uid = standalone_uid;
        recheck.agent_ref = "agy-ultra".into();
        recheck.model = "gemini-4-neon".into();
        assert!(
            !agent_providers::authorize(database, native, CONTROLLERS, recheck)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed
        );

        // 7. Prove one-time marker-guarded autonomous owner onboarding on an already-enrolled workspace:
        //    only the verified personal owner principal (oidc:greg -> github_id 12027037) is seeded with
        //    agents/agy-ultra owner grants; shared system:* service accounts (including Argo CD) and
        //    generic admin are strictly forbidden, unintended onboarding rows for them are remediated,
        //    and subsequent revocations/disables persist across future onboarding runs.
        let seeded_human = policy::github_human_id("12027037").unwrap();
        let owner_conn = owner.pool.get().await.unwrap();
        owner_conn
            .execute(
                "INSERT INTO ofz.humans(id,github_id) VALUES($1,'12027037') ON CONFLICT DO NOTHING",
                &[&seeded_human],
            )
            .await
            .unwrap();
        owner_conn
            .execute(
                "INSERT INTO ofz.memberships(human_id,role) VALUES($1,1),($1,2) ON CONFLICT DO NOTHING",
                &[&seeded_human],
            )
            .await
            .unwrap();
        // Pre-insert unintended onboarding-seeded rows to verify onboarding remediates them cleanly.
        for unintended in [
            "admin",
            "system:serviceaccount:argocd:argocd-application-controller",
        ] {
            owner_conn
                .execute(
                    "INSERT INTO ofz.principal_bindings(issuer_namespace,principal,human_id,enabled,reason,updated_by,updated_at_ms) VALUES('kubernetes',$1,$2,true,'stale unintended seed','ofz-onboarding',ofz.now_ms()) ON CONFLICT (issuer_namespace,principal) DO UPDATE SET enabled=true, updated_by='ofz-onboarding'",
                    &[&unintended, &seeded_human],
                )
                .await
                .unwrap();
        }
        let state = owner.state().await.unwrap();
        native
            .apply(
                &format!("fixture-seed-admin/{}", Uuid::new_v4()),
                state.version,
                &[
                    Update::touch(Relationship::new(
                        "platform",
                        "lab",
                        "member",
                        "human",
                        &seeded_human,
                    )),
                    Update::touch(Relationship::new(
                        "platform",
                        "lab",
                        "administrator",
                        "human",
                        &seeded_human,
                    )),
                ],
            )
            .await
            .unwrap();
        owner_conn
            .execute(
                "UPDATE ofz.platform_state SET version=version+1 WHERE singleton",
                &[],
            )
            .await
            .unwrap();
        owner_conn
            .execute(
                "UPDATE ofz.platform_policy_installations SET registry_hash=decode('0000000000000000000000000000000000000000000000000000000000000000','hex') WHERE completed",
                &[],
            )
            .await
            .unwrap();
        onboarding::execute(owner, native).await.unwrap();

        // Only the verified personal owner principal is authorized.
        let mut auto_swarm = req(p::AgentProviderStage::SwarmAdmission, "create");
        auto_swarm.resource_name = "seeded-owner-swarm".into();
        auto_swarm.resource_uid = Uuid::new_v4().to_string();
        auto_swarm.principal = principal("oidc:greg");
        auto_swarm.dry_run = true;
        auto_swarm.swarm_scopes = vec![p::AgentProviderScope {
            provider_resource_id: PROVIDER.into(),
            provider_account: "personal-google-ai".into(),
            allowed_agents: vec!["agy-ultra".into()],
            allowed_models: vec!["gemini-4-neon".into()],
        }];
        let auto_decision = agent_providers::authorize(database, native, ADMISSION, auto_swarm)
            .await
            .unwrap();
        assert!(
            auto_decision.decision.unwrap().allowed,
            "seeded personal principal oidc:greg should be authorized immediately after onboarding"
        );
        assert_eq!(auto_decision.issuer_human_id, seeded_human);

        // The API uses the owner's delegated grant, never a human binding for a service account.
        let mut api_run = req(p::AgentProviderStage::RunAdmission, "create");
        api_run.resource_name = "private-ultra-test".into();
        api_run.resource_uid = Uuid::new_v4().to_string();
        api_run.agent_ref = "agy-ultra".into();
        api_run.model = "gemini-4-neon".into();
        api_run.principal = Some(p::AgentProviderPrincipal {
            issuer_namespace: "agents-api".into(),
            principal: "system:serviceaccount:agents:agents-sa".into(),
        });
        let mut other = api_run.clone();
        other.provider_account = "other-account".into();
        assert!(
            !Box::pin(agent_providers::authorize(
                database, native, ADMISSION, other
            ))
            .await
            .unwrap()
            .decision
            .unwrap()
            .allowed
        );
        let grant = Box::pin(agent_providers::authorize(
            database,
            native,
            ADMISSION,
            api_run.clone(),
        ))
        .await
        .unwrap();
        assert!(grant.decision.unwrap().allowed);
        assert_eq!(grant.issuer_human_id, seeded_human);
        assert!(!grant.grant_id.is_empty());
        let mut launch = req(p::AgentProviderStage::LaunchRecheck, "launch");
        launch.run_name = api_run.resource_name.clone();
        launch.run_uid = api_run.resource_uid.clone();
        launch.agent_ref = api_run.agent_ref.clone();
        launch.model = api_run.model.clone();
        assert!(
            Box::pin(agent_providers::authorize(
                database,
                native,
                CONTROLLERS,
                launch.clone()
            ))
            .await
            .unwrap()
            .decision
            .unwrap()
            .allowed
        );

        // Shared service accounts (including Argo CD) and generic admin must remain remediated,
        // denied on authorization, and rejected when enabling bindings.
        for forbidden_principal in [
            "admin",
            "system:serviceaccount:argocd:argocd-application-controller",
        ] {
            let still_enabled: bool = owner_conn
                .query_one(
                    "SELECT enabled FROM ofz.principal_bindings WHERE issuer_namespace='kubernetes' AND principal=$1",
                    &[&forbidden_principal],
                )
                .await
                .unwrap()
                .get(0);
            assert!(
                !still_enabled,
                "onboarding must remediate unintended binding for {forbidden_principal}"
            );
            let mut forbidden_swarm = req(p::AgentProviderStage::SwarmAdmission, "create");
            forbidden_swarm.resource_name = "forbidden-principal-swarm".into();
            forbidden_swarm.resource_uid = Uuid::new_v4().to_string();
            forbidden_swarm.principal = principal(forbidden_principal);
            forbidden_swarm.dry_run = true;
            forbidden_swarm.swarm_scopes = vec![p::AgentProviderScope {
                provider_resource_id: PROVIDER.into(),
                provider_account: "personal-google-ai".into(),
                allowed_agents: vec!["agy-ultra".into()],
                allowed_models: vec!["gemini-4-neon".into()],
            }];
            assert!(
                !agent_providers::authorize(database, native, ADMISSION, forbidden_swarm)
                    .await
                    .unwrap()
                    .decision
                    .unwrap()
                    .allowed,
                "non-personal principal {forbidden_principal} must be denied"
            );
            assert_eq!(
                agent_providers::put_principal_binding(
                    database,
                    native,
                    ADMIN,
                    p::PutPrincipalBindingRequest {
                        operation_id: Uuid::new_v4().to_string(),
                        administrator: Some(administrator.clone()),
                        issuer_namespace: "kubernetes".into(),
                        principal: forbidden_principal.into(),
                        human_id: seeded_human.clone(),
                        enabled: true,
                        reason: "must reject enabling shared principal".into(),
                    },
                )
                .await
                .unwrap_err()
                .code(),
                Code::InvalidArgument
            );
        }

        // Disable seeded binding and revoke seeded delegate relation, then re-run onboarding;
        // one-time applied_command markers must ensure neither is restored.
        let disabled = agent_providers::put_principal_binding(
            database,
            native,
            ADMIN,
            p::PutPrincipalBindingRequest {
                operation_id: Uuid::new_v4().to_string(),
                administrator: Some(administrator.clone()),
                issuer_namespace: "kubernetes".into(),
                principal: "oidc:greg".into(),
                human_id: seeded_human.clone(),
                enabled: false,
                reason: "verify revocation permanence".into(),
            },
        )
        .await
        .unwrap();
        assert!(disabled.decision.unwrap().allowed);
        launch.operation_id = Uuid::new_v4().to_string();
        assert_eq!(
            Box::pin(agent_providers::authorize(
                database,
                native,
                CONTROLLERS,
                launch
            ))
            .await
            .unwrap_err()
            .code(),
            Code::PermissionDenied
        );
        api_run.operation_id = Uuid::new_v4().to_string();
        api_run.resource_uid = Uuid::new_v4().to_string();
        assert!(
            !Box::pin(agent_providers::authorize(
                database, native, ADMISSION, api_run
            ))
            .await
            .unwrap()
            .decision
            .unwrap()
            .allowed
        );
        let revoked_delegate = Box::pin(mutations::execute(
            database,
            native,
            ADMIN,
            Command::Relationships(p::WritePolicyRelationshipsRequest {
                operation_id: Uuid::new_v4().to_string(),
                administrator: Some(administrator.clone()),
                expected_policy_version: database.state().await.unwrap().version,
                workspace_id,
                reason: "verify grant revocation permanence".into(),
                relationships: vec![p::PolicyRelationship {
                    resource: Some(provider_resource),
                    relation: "delegator".into(),
                    subject_kind: "human".into(),
                    subject_id: seeded_human.clone(),
                    enabled: false,
                }],
            }),
        ))
        .await
        .unwrap();
        assert!(revoked_delegate.decision.allowed);
        owner_conn
            .execute(
                "UPDATE ofz.platform_policy_installations SET registry_hash=decode('1111111111111111111111111111111111111111111111111111111111111111','hex') WHERE completed",
                &[],
            )
            .await
            .unwrap();
        onboarding::execute(owner, native).await.unwrap();

        let mut denied_swarm = req(p::AgentProviderStage::SwarmAdmission, "create");
        denied_swarm.resource_name = "revoked-seeded-swarm".into();
        denied_swarm.resource_uid = Uuid::new_v4().to_string();
        denied_swarm.principal = principal("oidc:greg");
        denied_swarm.dry_run = true;
        denied_swarm.swarm_scopes = vec![p::AgentProviderScope {
            provider_resource_id: PROVIDER.into(),
            provider_account: "personal-google-ai".into(),
            allowed_agents: vec!["agy-ultra".into()],
            allowed_models: vec!["gemini-4-neon".into()],
        }];
        assert!(
            !agent_providers::authorize(database, native, ADMISSION, denied_swarm)
                .await
                .unwrap()
                .decision
                .unwrap()
                .allowed,
            "revoked/disabled seeded principal oidc:greg must stay denied after re-onboarding"
        );
    })
}
async fn kubernetes_fixture(
    directory: &std::path::Path,
    namespace: &str,
) -> (
    String,
    std::sync::Arc<std::sync::atomic::AtomicUsize>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let cert = std::fs::read(directory.join("server.crt")).unwrap();
    let key = std::fs::read(directory.join("server.key")).unwrap();
    let certificates = rustls_pemfile::certs(&mut cert.as_slice())
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let key = rustls_pemfile::private_key(&mut key.as_slice())
        .unwrap()
        .unwrap();
    let tls = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certificates, key)
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(std::sync::Arc::new(tls));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let namespace = namespace.to_owned();
    let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let requests = count.clone();
    let task = tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = acceptor.accept(stream).await.unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0; 4096];
            while !bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = stream.read(&mut buffer).await.unwrap();
                if n == 0 {
                    break;
                }
                bytes.extend_from_slice(&buffer[..n]);
                assert!(bytes.len() < 16384);
            }
            let request = String::from_utf8(bytes).unwrap();
            assert!(
                request
                    .to_ascii_lowercase()
                    .contains("authorization: bearer isolated-relay-kubernetes-credential")
            );
            requests.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let forbidden = request.starts_with("GET /api/v1/namespaces/fixture/pods/denied/log?");
            let body = if request.starts_with("GET /fixture/status HTTP/1.1") {
                serde_json::to_vec("second adapter").unwrap()
            } else if forbidden {
                b"PRIVATE_PROVIDER_ERROR".to_vec()
            } else if request.starts_with("GET /api/v1/namespaces/fixture/pods/fixture-pod/log?") {
                b"fixture log line\n".to_vec()
            } else if request.starts_with("GET /api/v1/namespaces/fixture/pods?") {
                serde_json::to_vec(&serde_json::json!({"items":[{"metadata":{"name":"fixture-pod","uid":"pod-uid"},"spec":{"containers":[{"env":[{"name":"PRIVATE_TOKEN","value":"must-never-leave-status"}]}]},"status":{"phase":"Running"}}]})).unwrap()
            } else {
                serde_json::to_vec(&serde_json::json!({"metadata":{"uid":namespace}})).unwrap()
            };
            let response = format!(
                "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                if forbidden { "403 Forbidden" } else { "200 OK" },
                body.len()
            );
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.write_all(&body).await.unwrap();
            stream.shutdown().await.unwrap();
        }
    });
    (format!("https://localhost:{port}"), count, task)
}
