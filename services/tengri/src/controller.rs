use std::{sync::Arc, time::Duration};

use anyhow::{Context, ensure};
use chrono::Utc;
use futures::StreamExt;
use k8s_openapi::api::{
    coordination::v1::Lease,
    core::v1::{ContainerStatus, PersistentVolumeClaim, Pod, Secret},
};
use kube::{
    Api, Client, ResourceExt,
    api::{DeleteParams, ListParams, Patch, PatchParams, PostParams, Preconditions},
    runtime::{Controller, controller::Action, watcher},
};
use serde_json::json;

use crate::{
    activity::{
        AgentWorkMonitor, current_ready_at, idle_deadline_passed, last_activity_at,
        last_activity_at_with_ready,
    },
    crd::{
        MicroVM, MicroVMArchitecture, MicroVMCondition, MicroVMDesiredState, MicroVMPhase,
        MicroVMSlot, MicroVMStatus,
    },
    identity::WorkloadIdentity,
    metrics,
    pod::{
        self, FINALIZER_NAME, HOME_NAME_ANNOTATION, HOME_UID_ANNOTATION, IMAGE_ANNOTATION,
        POD_UID_ANNOTATION, SLOT_SELECTOR,
    },
    slot::{
        Allocation, REPLAY_STARTUP_FENCE_MS, SlotState,
        client::{SlotClient, allocation_for, claim_for},
    },
    tickets::TicketStore,
};

const SLOT_COUNT: usize = 6;
const LIFECYCLE_KIND_ANNOTATION: &str = "runtime.proompteng.ai/lifecycle-kind";
const SPARE_POD_STARTUP_TIMEOUT: Duration = Duration::from_secs(120);
const STOPPED_POD_ANNOTATION: &str = "runtime.proompteng.ai/stopped-slot-pod-uid";
const TERMINAL_POD_ANNOTATION: &str = "runtime.proompteng.ai/terminal-slot-pod-uid";
const RETIRING_ANNOTATION: &str = "runtime.proompteng.ai/retiring-slot";

#[derive(Clone)]
pub struct ControllerContext {
    pub client: Client,
    pub namespace: String,
    pub tickets: TicketStore,
    pub guest_image: Arc<str>,
    pub runtime_image: Arc<str>,
    pub architecture: MicroVMArchitecture,
    pub identity: WorkloadIdentity,
    pub authorization: crate::authz::WorkspaceAuthorization,
    pub leadership: Option<crate::leadership::Guard>,
    pub agent_work: AgentWorkMonitor,
}

impl ControllerContext {
    fn leader(&self) -> anyhow::Result<&crate::leadership::Guard> {
        let guard = self
            .leadership
            .as_ref()
            .context("controller is not the elected leader")?;
        guard.fence()?;
        Ok(guard)
    }
}

pub async fn run(context: ControllerContext) {
    let maintenance = context.clone();
    let pool = async move {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        loop {
            interval.tick().await;
            if let Err(error) = maintain_pool(&maintenance).await {
                tracing::warn!(error = %error, "slot pool maintenance will retry");
            }
        }
    };
    let microvms = Api::<MicroVM>::namespaced(context.client.clone(), &context.namespace);
    let pods = Api::<Pod>::namespaced(context.client.clone(), &context.namespace);
    let reconciliation = Controller::new(microvms, watcher::Config::default())
        .owns(pods, watcher::Config::default())
        .run(
            reconcile,
            |_, error: &ReconcileError, _| {
                tracing::warn!(error = %error, "MicroVM reconciliation will retry");
                Action::requeue(Duration::from_secs(2))
            },
            Arc::new(context),
        )
        .for_each(|result| async move {
            if let Err(error) = result
                && !matches!(error, kube::runtime::controller::Error::ReconcilerFailed(..))
            {
                tracing::error!(operation = "controller.queue", error = %error, "MicroVM controller queue failed");
            }
        });
    tokio::pin!(pool, reconciliation);
    tokio::select! { _ = &mut pool => {}, _ = &mut reconciliation => {} }
}

#[derive(Debug, thiserror::Error)]
#[error("MicroVM lifecycle failed: {0}")]
struct ReconcileError(#[from] anyhow::Error);

#[tracing::instrument(
    name = "controller.microvm.reconcile",
    skip_all,
    err,
    fields(operation = "controller.microvm.reconcile")
)]
async fn reconcile(
    microvm: Arc<MicroVM>,
    context: Arc<ControllerContext>,
) -> Result<Action, ReconcileError> {
    let leadership = context.leader()?;
    let result = if microvm.metadata.deletion_timestamp.is_some() {
        cleanup(&context, &microvm).await.map(|_| ())
    } else {
        converge(&context, &microvm, leadership).await.map(|_| ())
    };
    if let Err(error) = &result
        && let Ok(Some(current)) =
            Api::<MicroVM>::namespaced(context.client.clone(), &context.namespace)
                .get_opt(&microvm.name_any())
                .await
        && current.uid() == microvm.uid()
        && current.metadata.generation == microvm.metadata.generation
    {
        let status = failure_status(&current, error);
        let _ = patch_status(
            &context.client,
            &context.namespace,
            &current,
            &status,
            metrics::global(),
            leadership,
        )
        .await;
    }
    result?;
    Ok(Action::requeue(Duration::from_secs(5)))
}

fn failure_status(microvm: &MicroVM, error: &anyhow::Error) -> MicroVMStatus {
    let mut status = microvm.status.clone().unwrap_or_default();
    if error.chain().any(|cause| {
        cause.downcast_ref::<tonic::Status>().is_some_and(|error| {
            matches!(
                error.code(),
                tonic::Code::Aborted
                    | tonic::Code::Cancelled
                    | tonic::Code::DeadlineExceeded
                    | tonic::Code::Unavailable
                    | tonic::Code::ResourceExhausted
            )
        }) || cause
            .downcast_ref::<reqwest::Error>()
            .is_some_and(|error| {
                error.is_timeout()
                    || error.is_connect()
                    || error.status().is_some_and(|status| {
                        status.is_server_error()
                            || matches!(
                                status,
                                reqwest::StatusCode::CONFLICT | reqwest::StatusCode::TOO_MANY_REQUESTS
                            )
                    })
            })
            || matches!(cause.downcast_ref::<kube::Error>(), Some(kube::Error::Api(error)) if error.code == 409 || error.code == 429 || error.code >= 500)
    }) {
        status.guest_ready = false;
        status.failure_reason = None;
        status.message = Some("Runtime status cannot be confirmed. Retrying.".into());
        let last_transition_at = status
            .conditions
            .first()
            .filter(|condition| condition.reason == "ReconcileUnavailable")
            .map(|condition| condition.last_transition_at.clone())
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        status.conditions = vec![MicroVMCondition {
            type_: "Ready".into(),
            status: "Unknown".into(),
            reason: "ReconcileUnavailable".into(),
            message: status.message.clone().expect("retry message"),
            last_transition_at,
        }];
        return status;
    }
    let capacity = error.downcast_ref::<NoPreparedSlot>().is_some();
    let phase = if capacity {
        MicroVMPhase::Pending
    } else {
        MicroVMPhase::Failed
    };
    let last_transition_at = status
        .conditions
        .first()
        .filter(|_| status.phase == phase)
        .map(|condition| condition.last_transition_at.clone())
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    status.phase = phase;
    status.guest_ready = false;
    status.failure_reason = Some(
        if capacity {
            "PoolPreparing"
        } else {
            "SnapshotLifecycleFailed"
        }
        .into(),
    );
    status.message = Some(error.to_string());
    status.conditions = vec![MicroVMCondition {
        type_: "Ready".into(),
        status: "False".into(),
        reason: status.failure_reason.clone().expect("failure reason"),
        message: error.to_string(),
        last_transition_at,
    }];
    status.observed_generation = microvm.metadata.generation.unwrap_or_default();
    status
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RuntimeIntent {
    Remove,
    CompleteIdleStop,
    Run,
    Resume,
    Pause,
    StopAfterSleep,
    Sleep,
}

fn runtime_intent(
    vm: &MicroVM,
    authority: &crate::ofz::proto::GetWorkspaceStateResponse,
) -> RuntimeIntent {
    use RuntimeIntent::*;
    let same_epoch = authority.runtime_epoch == vm.spec.runtime_epoch;
    if matches!(authority.state.as_str(), "removing" | "removed") {
        Remove
    } else if same_epoch && authority.running && crate::activity::has_idle_sleep_claim(vm) {
        CompleteIdleStop
    } else if authority.runtime_allowed {
        if same_epoch && vm.spec.desired_state == MicroVMDesiredState::Running {
            Run
        } else {
            Resume
        }
    } else if !authority.running {
        Sleep
    } else if authority.state == "active" {
        Pause
    } else {
        StopAfterSleep
    }
}

pub async fn converge(
    context: &ControllerContext,
    microvm: &MicroVM,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<MicroVM> {
    let ControllerContext {
        client,
        namespace,
        identity,
        tickets,
        authorization,
        agent_work,
        runtime_image,
        ..
    } = context;
    ensure!(
        microvm.metadata.deletion_timestamp.is_none(),
        "agent is terminating"
    );
    let api = Api::<MicroVM>::namespaced(client.clone(), namespace);
    leadership.fence()?;
    let authority = match authorization.runtime_state(microvm).await {
        Ok(authority) => Some(authority),
        Err(error) if error.code() == tonic::Code::NotFound => {
            leadership.fence()?;
            if let Err(error) = authorization.begin_enrollment(microvm).await {
                if error.downcast_ref::<tonic::Status>().is_some_and(|status| {
                    status.code() == tonic::Code::FailedPrecondition
                        && status.message() == "workspace reservation expired"
                }) {
                    leadership.fence()?;
                    api.delete(&microvm.name_any(), &delete_metadata(&microvm.metadata)?)
                        .await?;
                    return api.get(&microvm.name_any()).await.map_err(Into::into);
                }
                return Err(error);
            }
            None
        }
        Err(error) => return Err(error.into()),
    };
    let (microvm, validated_lease) =
        ensure_slot_with_lease(client, namespace, microvm, identity, leadership).await?;
    let authority = match authority {
        Some(authority) => authority,
        None => {
            leadership.fence()?;
            authorization.enroll(&microvm).await?;
            authorization.runtime_state(&microvm).await?
        }
    };
    let binding = microvm
        .spec
        .slot
        .as_ref()
        .context("missing retained home")?;
    ensure!(
        authority.home_uid == binding.pvc_uid
            && authority.reservation_id == microvm.spec.reservation_id,
        "Ofz retained-home binding changed"
    );
    let intent = runtime_intent(&microvm, &authority);
    let desired = match intent {
        RuntimeIntent::Remove => {
            leadership.fence()?;
            api.delete(&microvm.name_any(), &delete_metadata(&microvm.metadata)?)
                .await?;
            return api.get(&microvm.name_any()).await.map_err(Into::into);
        }
        RuntimeIntent::CompleteIdleStop => {
            leadership.fence()?;
            authorization.stop_runtime(&microvm).await?;
            return api.get(&microvm.name_any()).await.map_err(Into::into);
        }
        RuntimeIntent::Run | RuntimeIntent::Resume => MicroVMDesiredState::Running,
        RuntimeIntent::Sleep | RuntimeIntent::Pause | RuntimeIntent::StopAfterSleep => {
            MicroVMDesiredState::Sleeping
        }
    };
    let microvm = if microvm.spec.desired_state != desired
        || microvm.spec.runtime_epoch != authority.runtime_epoch
        || microvm.spec.owner_hash != authority.owner_id
        || microvm.spec.policy_version != authority.policy_version
    {
        leadership.fence()?;
        ensure!(
            crate::ofz::now_ms()? < authority.valid_until_unix_ms,
            "Ofz runtime authority expired"
        );
        let mut patch = json!({
            "metadata": {"resourceVersion": microvm.resource_version()},
            "spec": {"desiredState": desired, "runtimeEpoch": authority.runtime_epoch,
                    "policyVersion": authority.policy_version, "ownerHash": authority.owner_id},
        });
        if intent == RuntimeIntent::Resume {
            if microvm
                .metadata
                .annotations
                .as_ref()
                .and_then(|a| a.get(crate::activity::ACTIVE_RUN_ANNOTATION))
                .is_some_and(|value| crate::activity::is_idle_sleep_claim(value))
            {
                patch["metadata"]["annotations"][crate::activity::ACTIVE_RUN_ANNOTATION] =
                    serde_json::Value::Null;
            }
            let now = Utc::now();
            patch["spec"]["idleDeadline"] = json!(
                (now + chrono::Duration::minutes(i64::from(
                    microvm.spec.power.idle_timeout_minutes
                )))
                .to_rfc3339()
            );
            patch["metadata"]["annotations"][crate::activity::RESUME_STARTED_AT_ANNOTATION] =
                json!(now.to_rfc3339());
            patch["metadata"]["annotations"][LIFECYCLE_KIND_ANNOTATION] =
                json!(lifecycle_kind(&microvm));
        }
        let updated = api
            .patch(
                &microvm.name_any(),
                &PatchParams::default(),
                &Patch::Merge(patch),
            )
            .await?;
        ensure!(
            updated.uid() == microvm.uid()
                && updated.spec.slot == microvm.spec.slot
                && updated.spec.desired_state == desired
                && updated.spec.runtime_epoch == authority.runtime_epoch
                && updated.spec.owner_hash == authority.owner_id
                && updated.spec.policy_version == authority.policy_version
                && updated.metadata.generation.is_some()
                && updated.metadata.generation >= microvm.metadata.generation,
            "agent desired state changed during intent update; retry"
        );
        ensure!(
            updated.metadata.deletion_timestamp.is_none(),
            "agent is terminating"
        );
        updated
    } else {
        microvm
    };
    let pod = bound_pod_with_lease(client, namespace, &microvm, Some(&validated_lease)).await?;
    if let Some(terminal) = classify_terminal_pod(&pod) {
        metrics::global().clear_pty_sessions(&microvm.name_any());
        return commit_status(&api, client, namespace, &microvm, leadership, |current| {
            terminal_pod_status(current, &pod, &terminal)
        })
        .await;
    }
    if pod_phase_is_unknown(&pod) {
        return Err(tonic::Status::unavailable("slot Pod phase is Unknown").into());
    }
    let binding = microvm.spec.slot.as_ref().context("missing slot binding")?;
    let supervisor = SlotClient::new(
        identity,
        namespace,
        &pod,
        &binding.pvc_uid,
        &microvm.spec.image,
    )?;
    let allocation = allocation_for(&microvm)?;
    let status = supervisor.status().await?;
    ensure!(
        matches!(
            status.state,
            SlotState::Preparing | SlotState::Vacant { .. }
        ) || status
            .state
            .claim()
            .is_some_and(|claim| claim.allocation() == allocation),
        "slot owner or epoch changed"
    );
    if microvm.spec.desired_state == MicroVMDesiredState::Running
        && status.state.serves(&claim_for(&microvm)?)
        && crate::activity::current_ready_at(&microvm).is_some()
        && idle_deadline_passed(&microvm, Utc::now())
        && match agent_work.permits_sleep(&microvm).await {
            Ok(permitted) => permitted,
            Err(error) => {
                tracing::warn!(agent_id = %microvm.name_any(), error = %error, "automatic sleep deferred: agent work state cannot be confirmed");
                false
            }
        }
    {
        let current = api.get(&microvm.name_any()).await?;
        if current.resource_version() != microvm.resource_version()
            || !idle_deadline_passed(&current, Utc::now())
        {
            return Ok(current);
        }
        leadership.fence()?;
        let claimed =
            crate::activity::claim_idle_sleep(client.clone(), namespace, &current).await?;
        leadership.fence()?;
        authorization.stop_runtime(&claimed).await?;
        return api.get(&microvm.name_any()).await.map_err(Into::into);
    }
    let cold_recovery = microvm.spec.desired_state == MicroVMDesiredState::Running
        && status.state.lifecycle_fenced();
    let state = match (&status.state, microvm.spec.desired_state) {
        (_, MicroVMDesiredState::Running) if cold_recovery => {
            let runner = pod
                .spec
                .as_ref()
                .and_then(|spec| {
                    spec.containers
                        .iter()
                        .find(|container| container.name == "runner")
                })
                .context("claimed slot has no runner")?;
            // The fenced runner has reaped Firecracker. Upgrade only that runner,
            // leaving its already attached home, private root, and slot identity in place.
            let image_configured = runner.image.as_deref() == Some(runtime_image.as_ref());
            if !image_configured {
                update_slot_image(client, namespace, &pod, "runner", runtime_image, leadership)
                    .await?;
            }
            let running_image = pod
                .status
                .as_ref()
                .and_then(|status| status.container_statuses.as_ref())
                .and_then(|containers| {
                    containers
                        .iter()
                        .find(|container| container.name == "runner")
                })
                .filter(|container| {
                    container
                        .state
                        .as_ref()
                        .is_some_and(|state| state.running.is_some())
                })
                .map(|container| container.image_id.trim_start_matches("docker-pullable://"));
            // An observed Pod spec can still have its previous runner serving the socket.
            if image_configured && running_image == Some(runtime_image.as_ref()) {
                supervisor
                    .restore(&microvm, authorization, leadership)
                    .await?
            } else {
                crate::slot::runner::SlotStatus {
                    state: SlotState::ColdBooting {
                        claim: claim_for(&microvm)?,
                    },
                    ..status
                }
            }
        }
        (SlotState::Preparing | SlotState::Failed { .. } | SlotState::Stopped { .. }, _) => status,
        (_, MicroVMDesiredState::Running) => {
            let claim = claim_for(&microvm)?;
            if status.state.serves(&claim) {
                // Reinstall fencing on the readiness boundary so a restarted supervisor
                // resumes admitting guest requests without forcing a lifecycle transition.
                supervisor.install_fence(leadership.fence()?).await?;
                status
            } else {
                if let SlotState::Awake { claim: previous }
                | SlotState::Saving { claim: previous } = &status.state
                {
                    supervisor
                        .lifecycle("sleep", previous, leadership.fence()?)
                        .await?;
                }
                supervisor
                    .restore(&microvm, authorization, leadership)
                    .await?
            }
        }
        (_, MicroVMDesiredState::Sleeping) => {
            tickets
                .remove_agent(&microvm.uid().context("workspace UID required")?)
                .await?;
            metrics::global().clear_pty_sessions(&microvm.name_any());
            if matches!(
                status.state,
                SlotState::Sleeping { .. } | SlotState::Vacant { .. }
            ) {
                status
            } else {
                supervisor
                    .lifecycle(
                        "sleep",
                        status
                            .state
                            .claim()
                            .context("missing current runtime claim")?,
                        leadership.fence()?,
                    )
                    .await?
            }
        }
    };
    if intent == RuntimeIntent::StopAfterSleep {
        leadership.fence()?;
        authorization.stop_runtime(&microvm).await?;
    }
    commit_status_with_metrics(
        &api,
        client,
        namespace,
        &microvm,
        leadership,
        !cold_recovery,
        |current| status_for(current, &pod, &state.state, intent == RuntimeIntent::Pause),
    )
    .await
}

async fn commit_status<F>(
    api: &Api<MicroVM>,
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    leadership: &crate::leadership::Guard,
    build_status: F,
) -> anyhow::Result<MicroVM>
where
    F: Fn(&MicroVM) -> MicroVMStatus,
{
    commit_status_with_metrics(
        api,
        client,
        namespace,
        microvm,
        leadership,
        false,
        build_status,
    )
    .await
}

async fn commit_status_with_metrics<F>(
    api: &Api<MicroVM>,
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    leadership: &crate::leadership::Guard,
    observe_lifecycle_latency: bool,
    build_status: F,
) -> anyhow::Result<MicroVM>
where
    F: Fn(&MicroVM) -> MicroVMStatus,
{
    let mut current = api.get(&microvm.name_any()).await?;
    for _ in 0..3 {
        ensure!(
            current.uid() == microvm.uid() && current.spec.slot == microvm.spec.slot,
            "agent incarnation changed during its lifecycle"
        );
        ensure!(
            current.metadata.generation == microvm.metadata.generation,
            "agent desired state changed during its lifecycle; retry"
        );
        ensure!(
            current.metadata.deletion_timestamp.is_none(),
            "agent is terminating"
        );
        let status = build_status(&current);
        match patch_status(
            client,
            namespace,
            &current,
            &status,
            metrics::global(),
            leadership,
        )
        .await
        {
            Ok(updated) => {
                if observe_lifecycle_latency
                    && status.phase == MicroVMPhase::Ready
                    && current.status.as_ref().is_none_or(|s| !s.guest_ready)
                    && let Some((resume, millis)) = lifecycle_latency(&current, Utc::now())
                {
                    if resume {
                        metrics::global().observe_resume(millis);
                    } else {
                        metrics::global().observe_boot(millis);
                    }
                }
                return Ok(updated);
            }
            Err(error) if matches!(error.downcast_ref::<kube::Error>(), Some(kube::Error::Api(response)) if response.code == 409) =>
            {
                current = api.get(&microvm.name_any()).await?;
            }
            Err(error) => return Err(error),
        }
    }
    anyhow::bail!("agent status changed concurrently; retry the request")
}

fn lifecycle_kind(microvm: &MicroVM) -> &str {
    if let Some(status) = &microvm.status {
        if status
            .conditions
            .iter()
            .any(|condition| condition.reason == "AuthorizationPaused")
        {
            return "recovery";
        }
        if status.phase == MicroVMPhase::Ready
            || status.ready_at.is_some()
            || status
                .conditions
                .iter()
                .any(|condition| condition.reason == "GuestStopped")
        {
            return "resume";
        }
        if status
            .conditions
            .iter()
            .any(|condition| condition.reason == "GuestNotStarted")
        {
            return "boot";
        }
    }
    microvm
        .annotations()
        .get(LIFECYCLE_KIND_ANNOTATION)
        .map(String::as_str)
        .unwrap_or(if microvm.spec.runtime_epoch.is_empty() {
            "boot"
        } else {
            "unknown"
        })
}

fn lifecycle_latency(microvm: &MicroVM, now: chrono::DateTime<Utc>) -> Option<(bool, u64)> {
    // A recovered readiness probe is not a new boot. Persisted intent survives retries
    // and controller failover; the duration excludes admission before that intent.
    if microvm.status.as_ref().is_some_and(|s| {
        s.phase == MicroVMPhase::Ready
            || s.conditions
                .iter()
                .any(|condition| condition.reason == "AuthorizationPaused")
    }) {
        return None;
    }
    // This identity is written with the intent CAS, so a Failed reconciliation
    // cannot turn a resume into a boot. Skip unknown legacy attempts instead.
    let resume = match microvm
        .annotations()
        .get(LIFECYCLE_KIND_ANNOTATION)
        .map(String::as_str)
    {
        Some("resume") => true,
        Some("boot") => false,
        None if microvm.status.is_none() && microvm.spec.runtime_epoch.is_empty() => false,
        _ => return None,
    };
    let started = if resume {
        chrono::DateTime::parse_from_rfc3339(
            microvm
                .annotations()
                .get(crate::activity::RESUME_STARTED_AT_ANNOTATION)?,
        )
        .ok()?
        .with_timezone(&Utc)
    } else {
        chrono::DateTime::<Utc>::from_timestamp_millis(
            microvm
                .metadata
                .creation_timestamp
                .as_ref()?
                .0
                .as_millisecond(),
        )?
    };
    if microvm
        .status
        .as_ref()
        .and_then(|status| status.ready_at.as_deref())
        .and_then(|ready| chrono::DateTime::parse_from_rfc3339(ready).ok())
        .is_some_and(|ready| ready >= started)
    {
        return None;
    }
    let elapsed = now.signed_duration_since(started).to_std().ok()?;
    Some((resume, u64::try_from(elapsed.as_millis()).ok()?))
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum TerminalPodEvidence {
    NeverStarted {
        phase: String,
        reason: Option<String>,
        message: Option<String>,
    },
    AllContainersTerminated {
        phase: String,
        reason: Option<String>,
        message: Option<String>,
    },
    Ambiguous {
        phase: String,
        reason: Option<String>,
        message: Option<String>,
    },
}

impl TerminalPodEvidence {
    fn is_proven_terminated(&self) -> bool {
        matches!(
            self,
            Self::NeverStarted { .. } | Self::AllContainersTerminated { .. }
        )
    }

    fn phase(&self) -> &str {
        match self {
            Self::NeverStarted { phase, .. }
            | Self::AllContainersTerminated { phase, .. }
            | Self::Ambiguous { phase, .. } => phase,
        }
    }

    fn message(&self) -> String {
        let (phase, reason, message) = match self {
            Self::NeverStarted {
                phase,
                reason,
                message,
            }
            | Self::AllContainersTerminated {
                phase,
                reason,
                message,
            }
            | Self::Ambiguous {
                phase,
                reason,
                message,
            } => (phase.as_str(), reason.as_deref(), message.as_deref()),
        };
        match (
            reason.filter(|value| !value.is_empty()),
            message.filter(|value| !value.is_empty()),
        ) {
            (Some(reason), Some(message)) => {
                format!("Slot Pod terminated ({phase}: {reason}): {message}")
            }
            (Some(reason), None) => format!("Slot Pod terminated ({phase}: {reason})"),
            (None, Some(message)) => format!("Slot Pod terminated ({phase}): {message}"),
            (None, None) => {
                format!("Slot Pod terminated ({phase}); retain claim and home for fenced recovery")
            }
        }
    }
}

fn pod_phase_is_unknown(pod: &Pod) -> bool {
    pod.status
        .as_ref()
        .and_then(|status| status.phase.as_deref())
        == Some("Unknown")
}

fn container_is_positively_terminated(status: &ContainerStatus) -> bool {
    status.started != Some(true)
        && status.state.as_ref().is_some_and(|state| {
            state.running.is_none()
                && state.waiting.is_none()
                && state.terminated.as_ref().is_some_and(|terminated| {
                    terminated.reason.as_deref() != Some("ContainerStatusUnknown")
                })
        })
}

fn container_never_started(status: &ContainerStatus) -> bool {
    status.started != Some(true)
        && status.restart_count == 0
        && status.container_id.as_deref().is_none_or(str::is_empty)
        && status
            .state
            .as_ref()
            .is_none_or(|state| state.running.is_none() && state.terminated.is_none())
        && status
            .last_state
            .as_ref()
            .is_none_or(|state| state.running.is_none() && state.terminated.is_none())
}

fn condition_is_true(pod: &Pod, condition_type: &str) -> bool {
    pod.status
        .as_ref()
        .and_then(|status| status.conditions.as_ref())
        .is_some_and(|conditions| {
            conditions
                .iter()
                .any(|condition| condition.type_ == condition_type && condition.status == "True")
        })
}

fn classify_terminal_pod(pod: &Pod) -> Option<TerminalPodEvidence> {
    let status = pod.status.as_ref()?;
    let phase = status.phase.as_deref()?;
    if !matches!(phase, "Failed" | "Succeeded") {
        return None;
    }
    let reason = status.reason.clone();
    let message = status.message.clone();
    let spec_containers = pod
        .spec
        .as_ref()
        .map(|spec| spec.containers.as_slice())
        .unwrap_or_default();
    let spec_init_containers = pod
        .spec
        .as_ref()
        .and_then(|spec| spec.init_containers.as_deref())
        .unwrap_or_default();
    let container_statuses = status.container_statuses.as_deref().unwrap_or_default();
    let init_statuses = status
        .init_container_statuses
        .as_deref()
        .unwrap_or_default();
    let ephemeral_ok = status
        .ephemeral_container_statuses
        .as_deref()
        .unwrap_or_default()
        .iter()
        .all(|container| {
            container_is_positively_terminated(container) || container_never_started(container)
        });
    let ready_active = condition_is_true(pod, "Ready") || condition_is_true(pod, "ContainersReady");

    if !spec_containers.is_empty() && !ready_active && ephemeral_ok {
        let all_app_terminated = !container_statuses.is_empty()
            && container_statuses
                .iter()
                .all(container_is_positively_terminated)
            && spec_containers.iter().all(|spec| {
                container_statuses.iter().any(|status| {
                    status.name == spec.name && container_is_positively_terminated(status)
                })
            });
        let all_init_terminated = init_statuses.iter().all(container_is_positively_terminated)
            && spec_init_containers.iter().all(|spec| {
                init_statuses.iter().any(|status| {
                    status.name == spec.name && container_is_positively_terminated(status)
                })
            });
        if all_app_terminated && all_init_terminated {
            return Some(TerminalPodEvidence::AllContainersTerminated {
                phase: phase.into(),
                reason,
                message,
            });
        }

        if phase == "Failed"
            && !condition_is_true(pod, "Initialized")
            && container_statuses.iter().all(container_never_started)
            && init_statuses.iter().all(|container| {
                container_is_positively_terminated(container) || container_never_started(container)
            })
        {
            let init_failed = init_statuses.iter().any(|container| {
                container_is_positively_terminated(container)
                    && container
                        .state
                        .as_ref()
                        .and_then(|state| state.terminated.as_ref())
                        .is_some_and(|terminated| terminated.exit_code != 0)
            });
            let admission_rejected = status.pod_ip.is_none()
                && status.pod_ips.as_ref().is_none_or(Vec::is_empty)
                && container_statuses.is_empty()
                && init_statuses.is_empty()
                && reason
                    .as_deref()
                    .is_some_and(|value| !value.is_empty() && value != "NodeLost");
            if init_failed || admission_rejected {
                return Some(TerminalPodEvidence::NeverStarted {
                    phase: phase.into(),
                    reason,
                    message,
                });
            }
        }
    }

    Some(TerminalPodEvidence::Ambiguous {
        phase: phase.into(),
        reason,
        message,
    })
}

fn terminal_pod_status(
    microvm: &MicroVM,
    pod: &Pod,
    terminal: &TerminalPodEvidence,
) -> MicroVMStatus {
    let now = Utc::now();
    let reason = "SlotPodTerminal";
    let message = terminal.message();
    let binding = microvm.spec.slot.as_ref().expect("bound MicroVM");
    let previous_transition = microvm
        .status
        .as_ref()
        .filter(|status| status.phase == MicroVMPhase::Failed)
        .and_then(|status| status.conditions.first())
        .filter(|condition| {
            condition.type_ == "Ready" && condition.status == "False" && condition.reason == reason
        })
        .map(|condition| condition.last_transition_at.clone());
    MicroVMStatus {
        observed_policy_version: microvm.spec.policy_version,
        runtime_epoch: microvm.spec.runtime_epoch.clone(),
        phase: MicroVMPhase::Failed,
        pod_name: Some(binding.name.clone()),
        pod_uid: Some(binding.pod_uid.clone()),
        pvc_name: Some(binding.pvc_name.clone()),
        pod_ip: pod.status.as_ref().and_then(|status| status.pod_ip.clone()),
        node_name: pod.spec.as_ref().and_then(|spec| spec.node_name.clone()),
        guest_ready: false,
        failure_reason: Some(reason.into()),
        message: Some(message.clone()),
        ready_at: None,
        last_activity_at: last_activity_at(microvm),
        observed_generation: microvm.metadata.generation.unwrap_or_default(),
        conditions: vec![MicroVMCondition {
            type_: "Ready".into(),
            status: "False".into(),
            reason: reason.into(),
            message,
            last_transition_at: previous_transition.unwrap_or_else(|| now.to_rfc3339()),
        }],
        ..Default::default()
    }
}

fn has_pod_termination_receipt(
    annotations: &std::collections::BTreeMap<String, String>,
    pod_uid: Option<&str>,
) -> bool {
    match pod_uid {
        Some(uid) => {
            annotations.get(STOPPED_POD_ANNOTATION).map(String::as_str) == Some(uid)
                || annotations.get(TERMINAL_POD_ANNOTATION).map(String::as_str) == Some(uid)
        }
        None => {
            annotations.contains_key(STOPPED_POD_ANNOTATION)
                || annotations.contains_key(TERMINAL_POD_ANNOTATION)
        }
    }
}

fn status_for(
    microvm: &MicroVM,
    pod: &Pod,
    state: &SlotState,
    authorization_paused: bool,
) -> MicroVMStatus {
    let now = Utc::now();
    let fenced = state.lifecycle_fenced();
    let phase = match state {
        SlotState::Awake { .. } => MicroVMPhase::Ready,
        SlotState::Sleeping { .. } => MicroVMPhase::Sleeping,
        SlotState::Vacant { .. } if microvm.spec.desired_state == MicroVMDesiredState::Sleeping => {
            MicroVMPhase::Sleeping
        }
        SlotState::Failed { .. } if fenced => match microvm.spec.desired_state {
            MicroVMDesiredState::Running => MicroVMPhase::Booting,
            MicroVMDesiredState::Sleeping => MicroVMPhase::Sleeping,
        },
        SlotState::Failed { .. } | SlotState::Stopped { .. } => MicroVMPhase::Failed,
        _ => MicroVMPhase::Booting,
    };
    let ready = phase == MicroVMPhase::Ready;
    let (reason, message) = match state {
        _ if authorization_paused && phase == MicroVMPhase::Sleeping => (
            "AuthorizationPaused",
            "Authorization is temporarily unavailable; the saved workspace will resume automatically.",
        ),
        SlotState::Awake { .. } => (
            "GuestReady",
            "Files, terminal, and initialized Codex passed the guest readiness checks",
        ),
        SlotState::ColdBooting { .. } | SlotState::Failed { .. }
            if phase == MicroVMPhase::Booting =>
        {
            (
                "RetainedDiskBootInProgress",
                "Restarting the workspace from its retained disks",
            )
        }
        SlotState::Failed { .. } if fenced => (
            "RetainedDisksStopped",
            "The workspace is stopped and can resume from its retained disks",
        ),
        SlotState::Sleeping { .. } => (
            "GuestStopped",
            "Guest process is stopped and snapshot pages are evicted",
        ),
        SlotState::Vacant { .. } if microvm.spec.desired_state == MicroVMDesiredState::Sleeping => {
            (
                "GuestNotStarted",
                "Prepared snapshot is stopped; no runtime has been authorized",
            )
        }
        SlotState::Failed { message, .. } => ("SnapshotLifecycleFailed", message.as_str()),
        SlotState::Stopped { .. } => ("GuestTerminated", "Guest process termination is proven"),
        _ => (
            "SnapshotLifecycleInProgress",
            "Slot preparation or lifecycle operation is in progress",
        ),
    };
    let binding = microvm.spec.slot.as_ref().expect("bound MicroVM");
    let condition_status = if ready { "True" } else { "False" };
    let previous_transition = microvm
        .status
        .as_ref()
        .filter(|s| s.phase == phase)
        .and_then(|s| s.conditions.first())
        .filter(|c| c.type_ == "Ready" && c.status == condition_status && c.reason == reason)
        .map(|c| c.last_transition_at.clone());
    let ready_at = ready.then(|| {
        microvm
            .status
            .as_ref()
            .filter(|s| {
                s.phase == MicroVMPhase::Ready
                    && s.guest_ready
                    && s.runtime_epoch == microvm.spec.runtime_epoch
                    && s.pod_uid.as_deref() == Some(binding.pod_uid.as_str())
            })
            .and_then(|s| s.ready_at.clone())
            .unwrap_or_else(|| now.to_rfc3339())
    });
    let effective_ready_at = ready_at.as_deref().or_else(|| current_ready_at(microvm));
    let last_activity_at = last_activity_at_with_ready(microvm, effective_ready_at);
    let mut conditions = vec![MicroVMCondition {
        type_: "Ready".into(),
        status: condition_status.into(),
        reason: reason.into(),
        message: message.into(),
        last_transition_at: previous_transition.unwrap_or_else(|| now.to_rfc3339()),
    }];
    // Keep GuestStopped as the lifecycle signal. Only the controller's claim
    // for this runtime proves a timer fired. A passed deadline alone cannot.
    if phase == MicroVMPhase::Sleeping
        && reason == "GuestStopped"
        && crate::activity::has_idle_sleep_claim(microvm)
    {
        conditions.push(MicroVMCondition {
            type_: "AutomaticSleep".into(),
            status: "True".into(),
            reason: "IdleTimeout".into(),
            message: "The workspace went to sleep after inactivity.".into(),
            last_transition_at: conditions[0].last_transition_at.clone(),
        });
    }
    MicroVMStatus {
        observed_policy_version: microvm.spec.policy_version,
        runtime_epoch: microvm.spec.runtime_epoch.clone(),
        phase,
        pod_name: Some(binding.name.clone()),
        pod_uid: Some(binding.pod_uid.clone()),
        pvc_name: Some(binding.pvc_name.clone()),
        pod_ip: pod.status.as_ref().and_then(|s| s.pod_ip.clone()),
        node_name: pod.spec.as_ref().and_then(|s| s.node_name.clone()),
        guest_ready: ready,
        failure_reason: (phase == MicroVMPhase::Failed).then(|| reason.into()),
        message: (phase == MicroVMPhase::Failed).then(|| message.into()),
        ready_at,
        last_activity_at,
        observed_generation: microvm.metadata.generation.unwrap_or_default(),
        conditions,
        ..Default::default()
    }
}

async fn patch_status(
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    status: &MicroVMStatus,
    metrics: &metrics::Metrics,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<MicroVM> {
    if microvm.status.as_ref() == Some(status) {
        return Ok(microvm.clone());
    }
    leadership.fence()?;
    let updated = Api::<MicroVM>::namespaced(client.clone(), namespace)
        .patch_status(
            &microvm.name_any(),
            &PatchParams::default(),
            &Patch::Merge(json!({"metadata": {"resourceVersion": microvm.resource_version()}, "status": status})),
        )
        .await?;
    if status.phase == MicroVMPhase::Failed
        && microvm
            .status
            .as_ref()
            .is_none_or(|s| s.phase != MicroVMPhase::Failed)
    {
        metrics.record_guest_failure();
    }
    Ok(updated)
}

#[cfg(test)]
pub async fn ensure_slot(
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    identity: &WorkloadIdentity,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<MicroVM> {
    ensure_slot_with_lease(client, namespace, microvm, identity, leadership)
        .await
        .map(|(microvm, _)| microvm)
}

async fn ensure_slot_with_lease(
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    identity: &WorkloadIdentity,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<(MicroVM, Lease)> {
    let api = Api::<MicroVM>::namespaced(client.clone(), namespace);
    let leases = Api::<Lease>::namespaced(client.clone(), namespace);
    let pods = Api::<Pod>::namespaced(client.clone(), namespace);
    let mut current = microvm.clone();
    for _ in 0..SLOT_COUNT + 1 {
        leadership.fence()?;
        ensure!(
            current.metadata.deletion_timestamp.is_none(),
            "agent is terminating"
        );
        if let Some(binding) = &current.spec.slot {
            let mut lease = leases.get(&binding.name).await?;
            let expected = allocation_for(&current)?;
            if let Some(holder) = lease.spec.as_ref().and_then(|s| s.holder_identity.as_ref()) {
                let holder: Allocation = serde_json::from_str(holder)?;
                if holder != expected {
                    // This candidate lost the Lease CAS before any guest could be started.
                    let pod = pods.get(&binding.name).await?;
                    let status = SlotClient::new(
                        identity,
                        namespace,
                        &pod,
                        &binding.pvc_uid,
                        &current.spec.image,
                    )?
                    .status()
                    .await?;
                    ensure!(
                        status
                            .state
                            .claim()
                            .is_none_or(|claim| claim.allocation() != expected),
                        "slot claim changed after execution; retain disks for fenced recovery"
                    );
                    ensure!(
                        current
                            .status
                            .as_ref()
                            .is_none_or(|s| s.pod_uid.as_ref() != Some(&binding.pod_uid)),
                        "active slot Lease was reassigned; retain disks for fenced recovery"
                    );
                    leadership.fence()?;
                    current = api.patch(&current.name_any(), &PatchParams::default(), &Patch::Merge(json!({"metadata": {"resourceVersion": current.resource_version()}, "spec": {"slot": null}}))).await?;
                    continue;
                }
            } else {
                let spec = lease.spec.get_or_insert_default();
                ensure!(
                    u64::try_from(spec.lease_transitions.unwrap_or_default())?.checked_add(1)
                        == Some(expected.epoch),
                    "slot candidate was cancelled"
                );
                spec.holder_identity = Some(serde_json::to_string(&expected)?);
                spec.lease_transitions = Some(i32::try_from(expected.epoch)?);
                lease.metadata = pod::owned_metadata(lease.metadata, &current);
                leadership.fence()?;
                match leases
                    .replace(&binding.name, &PostParams::default(), &lease)
                    .await
                {
                    Ok(claimed) => lease = claimed,
                    Err(kube::Error::Api(error)) if error.code == 409 => {
                        current = api.get(&current.name_any()).await?;
                        continue;
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            if current.status.as_ref().and_then(|s| s.pod_uid.as_ref()) == Some(&binding.pod_uid) {
                ensure!(
                    lease.annotations().get(POD_UID_ANNOTATION) == Some(&binding.pod_uid)
                        && lease.annotations().get(HOME_UID_ANNOTATION) == Some(&binding.pvc_uid)
                        && lease.annotations().get(HOME_NAME_ANNOTATION) == Some(&binding.pvc_name),
                    "slot Pod or home binding changed"
                );
                return Ok((current, lease));
            }
            let bound = bind_microvm(client, namespace, &current, &lease, leadership).await?;
            return Ok((bound, lease));
        }
        let enrolled = leases
            .list(&ListParams::default().labels(SLOT_SELECTOR))
            .await?
            .items
            .into_iter()
            .filter(|lease| {
                lease
                    .spec
                    .as_ref()
                    .and_then(|s| s.holder_identity.as_ref())
                    .is_some_and(|holder| {
                        serde_json::from_str::<Allocation>(holder).is_ok_and(|claim| {
                            claim.microvm_id == current.name_any()
                                && Some(claim.microvm_uid) == current.uid()
                        })
                    })
            })
            .collect::<Vec<_>>();
        ensure!(
            enrolled.len() <= 1,
            "agent has multiple slot claims; retain all homes for recovery"
        );
        if let Some(lease) = enrolled.into_iter().next() {
            let bound = bind_microvm(client, namespace, &current, &lease, leadership).await?;
            return Ok((bound, lease));
        }
        ensure!(
            current
                .status
                .as_ref()
                .and_then(|s| s.pvc_name.as_ref())
                .is_none(),
            "retained home requires explicit slot enrollment; refusing to replace its PVC"
        );
        let candidate = prepared_slot(client, namespace, &current.spec.image, identity).await?;
        // Bind the MicroVM first. Its resourceVersion prevents two slots for the same UID.
        leadership.fence()?;
        match api.patch(&current.name_any(), &PatchParams::default(), &Patch::Merge(json!({"metadata": {"resourceVersion": current.resource_version()}, "spec": {"slot": candidate}}))).await {
            Ok(bound) => current = bound,
            Err(kube::Error::Api(error)) if error.code == 409 => current = api.get(&current.name_any()).await?,
            Err(error) => return Err(error.into()),
        }
        ensure!(
            current.uid() == microvm.uid(),
            "agent incarnation changed while claiming a slot"
        );
    }
    anyhow::bail!("slot claims changed concurrently; retry the request")
}

pub async fn prepared_slot(
    client: &Client,
    namespace: &str,
    image: &str,
    identity: &WorkloadIdentity,
) -> anyhow::Result<MicroVMSlot> {
    let leases = Api::<Lease>::namespaced(client.clone(), namespace);
    let pods = Api::<Pod>::namespaced(client.clone(), namespace);
    let list = leases
        .list(&ListParams::default().labels(SLOT_SELECTOR))
        .await?;
    let mut candidate = None;
    for lease in list.items {
        if lease
            .spec
            .as_ref()
            .and_then(|s| s.holder_identity.as_ref())
            .is_some()
        {
            continue;
        }
        let annotations = lease.annotations();
        if annotations.get(IMAGE_ANNOTATION).map(String::as_str) != Some(image) {
            continue;
        }
        let Some(pod) = pods.get_opt(&lease.name_any()).await? else {
            continue;
        };
        if pod.metadata.deletion_timestamp.is_some() {
            continue;
        }
        let Some(pod_uid) = annotations.get(POD_UID_ANNOTATION) else {
            continue;
        };
        ensure!(
            pod.uid().as_ref() == Some(pod_uid),
            "slot Pod identity changed"
        );
        if classify_terminal_pod(&pod).is_some() || pod_phase_is_unknown(&pod) {
            continue;
        }
        if !pod
            .status
            .as_ref()
            .and_then(|s| s.conditions.as_ref())
            .is_some_and(|conditions| {
                conditions
                    .iter()
                    .any(|c| c.type_ == "Ready" && c.status == "True")
            })
        {
            continue;
        }
        let pvc_uid = annotations
            .get(HOME_UID_ANNOTATION)
            .context("slot has no home UID")?;
        let status = match async {
            SlotClient::new(identity, namespace, &pod, pvc_uid, image)?
                .status()
                .await
        }
        .await
        {
            Ok(status) => status,
            Err(error) => {
                tracing::warn!(slot = %lease.name_any(), error = %error, "prepared slot is unreachable");
                continue;
            }
        };
        if !matches!(status.state, SlotState::Vacant { .. }) {
            continue;
        }
        candidate = Some(MicroVMSlot {
            name: lease.name_any(),
            pod_uid: pod_uid.clone(),
            pvc_name: annotations
                .get(HOME_NAME_ANNOTATION)
                .context("slot has no home name")?
                .clone(),
            pvc_uid: pvc_uid.clone(),
            epoch: u64::try_from(
                lease
                    .spec
                    .as_ref()
                    .and_then(|s| s.lease_transitions)
                    .unwrap_or_default(),
            )?
            .checked_add(1)
            .context("slot epoch exhausted")?,
        });
        break;
    }
    candidate.ok_or_else(|| NoPreparedSlot.into())
}

#[derive(Debug, thiserror::Error)]
#[error("no prepared slot is available; pool capacity is full or still preparing")]
pub struct NoPreparedSlot;

async fn bind_microvm(
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    lease: &Lease,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<MicroVM> {
    let claim: Allocation = serde_json::from_str(
        lease
            .spec
            .as_ref()
            .and_then(|s| s.holder_identity.as_deref())
            .context("slot has no owner")?,
    )?;
    ensure!(
        claim.microvm_uid == microvm.uid().context("MicroVM has no UID")?
            && claim.microvm_id == microvm.name_any(),
        "slot is claimed by another agent"
    );
    let annotations = lease.annotations();
    let slot = binding_for(lease, &claim)?;
    ensure!(
        annotations.get(IMAGE_ANNOTATION) == Some(&microvm.spec.image),
        "slot boot image differs from its agent"
    );
    let api = Api::<MicroVM>::namespaced(client.clone(), namespace);
    let current = api.get(&microvm.name_any()).await?;
    ensure!(
        current.uid() == microvm.uid()
            && current
                .spec
                .slot
                .as_ref()
                .is_none_or(|existing| existing == &slot),
        "agent slot changed concurrently"
    );
    let bound = if current.spec.slot.is_none() {
        leadership.fence()?;
        api.patch(&current.name_any(), &PatchParams::default(), &Patch::Merge(json!({"metadata": {"resourceVersion": current.resource_version()}, "spec": {"slot": slot}}))).await?
    } else {
        current
    };
    adopt_resources(client, namespace, &bound, leadership).await?;
    Ok(bound)
}

fn binding_for(lease: &Lease, claim: &Allocation) -> anyhow::Result<MicroVMSlot> {
    claim.validate()?;
    let annotations = lease.annotations();
    Ok(MicroVMSlot {
        name: lease.name_any(),
        pod_uid: annotations
            .get(POD_UID_ANNOTATION)
            .context("missing slot Pod UID")?
            .clone(),
        pvc_name: annotations
            .get(HOME_NAME_ANNOTATION)
            .context("missing home name")?
            .clone(),
        pvc_uid: annotations
            .get(HOME_UID_ANNOTATION)
            .context("missing home UID")?
            .clone(),
        epoch: claim.epoch,
    })
}

async fn adopt_resources(
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<()> {
    let slot = microvm.spec.slot.as_ref().context("missing slot")?;
    let pods = Api::<Pod>::namespaced(client.clone(), namespace);
    let pod = pods.get(&slot.name).await?;
    ensure!(
        pod.uid().as_deref() == Some(&slot.pod_uid),
        "slot Pod changed during adoption"
    );
    let owner = pod::owned_metadata(Default::default(), microvm).owner_references;
    ensure_adoptable(&pod.metadata, microvm)?;
    leadership.fence()?;
    pods.patch(&slot.name, &PatchParams::default(), &Patch::Merge(json!({"metadata": {"resourceVersion": pod.resource_version(), "ownerReferences": owner}}))).await?;
    let homes = Api::<PersistentVolumeClaim>::namespaced(client.clone(), namespace);
    let home = homes.get(&slot.pvc_name).await?;
    ensure_adoptable(&home.metadata, microvm)?;
    pod::validate_home(&home)?;
    ensure!(
        home.uid().as_deref() == Some(&slot.pvc_uid),
        "home PVC changed during adoption"
    );
    leadership.fence()?;
    homes.patch(&slot.pvc_name, &PatchParams::default(), &Patch::Merge(json!({"metadata": {"resourceVersion": home.resource_version(), "ownerReferences": owner,
        "annotations": {pod::PERSISTENT_BLOCK_INITIALIZATION_ANNOTATION: "complete"}}}))).await?;
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    let secret_name = pod::bootstrap_secret_name(&slot.name);
    let secret = secrets.get(&secret_name).await?;
    ensure_adoptable(&secret.metadata, microvm)?;
    leadership.fence()?;
    secrets.patch(&secret_name, &PatchParams::default(), &Patch::Merge(json!({"metadata": {"resourceVersion": secret.resource_version(), "ownerReferences": owner}}))).await?;
    Ok(())
}

fn ensure_adoptable(metadata: &kube::api::ObjectMeta, microvm: &MicroVM) -> anyhow::Result<()> {
    ensure!(
        metadata
            .owner_references
            .as_ref()
            .is_none_or(|owners| owners.iter().all(|owner| owner.kind == "MicroVM"
                && Some(owner.uid.as_str()) == microvm.metadata.uid.as_deref())),
        "slot resource belongs to another owner"
    );
    Ok(())
}

async fn bound_pod(client: &Client, namespace: &str, microvm: &MicroVM) -> anyhow::Result<Pod> {
    bound_pod_with_lease(client, namespace, microvm, None).await
}

fn lease_matches_binding(lease: &Lease, microvm: &MicroVM, slot: &MicroVMSlot) -> bool {
    let Ok(expected) = allocation_for(microvm) else {
        return false;
    };
    let claim_matches = lease
        .spec
        .as_ref()
        .and_then(|spec| spec.holder_identity.as_deref())
        .and_then(|holder| serde_json::from_str::<Allocation>(holder).ok())
        .is_some_and(|claim| claim == expected);
    lease.name_any() == slot.name
        && claim_matches
        && lease.annotations().get(POD_UID_ANNOTATION) == Some(&slot.pod_uid)
        && lease.annotations().get(HOME_UID_ANNOTATION) == Some(&slot.pvc_uid)
        && lease.annotations().get(HOME_NAME_ANNOTATION) == Some(&slot.pvc_name)
}

async fn bound_pod_with_lease(
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    validated_lease: Option<&Lease>,
) -> anyhow::Result<Pod> {
    let slot = microvm.spec.slot.as_ref().context("agent has no slot")?;
    if !validated_lease.is_some_and(|lease| lease_matches_binding(lease, microvm, slot)) {
        let lease = Api::<Lease>::namespaced(client.clone(), namespace)
            .get(&slot.name)
            .await?;
        let claim: Allocation = serde_json::from_str(
            lease
                .spec
                .as_ref()
                .and_then(|s| s.holder_identity.as_deref())
                .context("slot owner is missing")?,
        )?;
        ensure!(
            claim == allocation_for(microvm)?,
            "slot Lease owner or epoch changed"
        );
    }
    let pod = Api::<Pod>::namespaced(client.clone(), namespace)
        .get(&slot.name)
        .await?;
    ensure!(
        pod.uid().as_deref() == Some(&slot.pod_uid) && pod.metadata.deletion_timestamp.is_none(),
        "slot Pod is missing or replaced; retain its claim until the old VMM and storage writer are fenced"
    );
    Ok(pod)
}

async fn cleanup(context: &ControllerContext, microvm: &MicroVM) -> anyhow::Result<()> {
    context.leader()?;
    let enrolled = context
        .authorization
        .require_removing(microvm)
        .await
        .context("remove workspace authorization")?;
    let uid = microvm.uid().context("workspace UID required")?;
    // Sleeping drops leases too. Remove public builds only during authorized deletion.
    crate::publications::remove_workspace(context.tickets.database(), &uid).await?;
    context.tickets.remove_agent(&uid).await?;
    metrics::global().clear_pty_sessions(&microvm.name_any());
    let client = &context.client;
    let namespace = &context.namespace;
    let api = Api::<MicroVM>::namespaced(client.clone(), namespace);
    let unclaimed = if has_pod_termination_receipt(microvm.annotations(), None) {
        false
    } else if let Some(slot) = &microvm.spec.slot {
        release_unclaimed_slot(client, namespace, microvm, slot, context.leader()?).await?
    } else {
        false
    };
    ensure!(
        enrolled || !has_pod_termination_receipt(microvm.annotations(), None),
        "stopped retained home is missing from Ofz; retain it for fenced recovery"
    );
    ensure!(
        !enrolled || !unclaimed,
        "enrolled retained-home claim changed; retain it for fenced recovery"
    );
    ensure!(
        enrolled || unclaimed || microvm.spec.slot.is_none(),
        "claimed retained home requires Ofz enrollment before approved removal"
    );
    if !unclaimed && let Some(slot) = &microvm.spec.slot {
        if !has_pod_termination_receipt(microvm.annotations(), Some(&slot.pod_uid)) {
            let pod = bound_pod(client, namespace, microvm).await?;
            let receipt_annotation = match classify_terminal_pod(&pod) {
                Some(evidence) if evidence.is_proven_terminated() => TERMINAL_POD_ANNOTATION,
                Some(evidence) => {
                    anyhow::bail!(
                        "slot Pod is terminal ({}) without positive container termination proof; retain owner and disks",
                        evidence.phase()
                    );
                }
                None => {
                    ensure!(
                        !pod_phase_is_unknown(&pod),
                        "slot Pod phase is Unknown; VMM termination is not proven; retain owner and disks"
                    );
                    let supervisor = SlotClient::new(
                        &context.identity,
                        namespace,
                        &pod,
                        &slot.pvc_uid,
                        &microvm.spec.image,
                    )?;
                    let status = supervisor
                        .stop(&allocation_for(microvm)?, context.leader()?.fence()?)
                        .await?;
                    ensure!(
                        matches!(status.state, SlotState::Stopped { .. }),
                        "VMM termination is not proven; retain owner and disks"
                    );
                    STOPPED_POD_ANNOTATION
                }
            };
            // Persist the receipt before deleting the only process that can prove termination.
            context.leader()?;
            api.patch(
                &microvm.name_any(),
                &PatchParams::default(),
                &Patch::Merge(json!({
                    "metadata": {"resourceVersion": microvm.resource_version(),
                        "annotations": {receipt_annotation: slot.pod_uid}}
                })),
            )
            .await?;
        }
        delete_slot_assets(client, namespace, slot, Some(microvm), context.leader()?).await?;
        let leases = Api::<Lease>::namespaced(client.clone(), namespace);
        if let Some(lease) = leases.get_opt(&slot.name).await? {
            let claim: Allocation = serde_json::from_str(
                lease
                    .spec
                    .as_ref()
                    .and_then(|s| s.holder_identity.as_deref())
                    .context("missing deletion claim")?,
            )?;
            ensure!(
                claim == allocation_for(microvm)?,
                "slot owner changed during deletion"
            );
            context.leader()?;
            leases
                .delete(&slot.name, &delete_metadata(&lease.metadata)?)
                .await?;
        }
    } else if microvm.spec.slot.is_none() {
        ensure!(
            microvm
                .status
                .as_ref()
                .and_then(|s| s.pvc_name.as_ref())
                .is_none(),
            "retained home must be enrolled before owner-scoped deletion"
        );
        let leases = Api::<Lease>::namespaced(client.clone(), namespace)
            .list(&ListParams::default().labels(SLOT_SELECTOR))
            .await?;
        ensure!(
            !leases.items.iter().any(|lease| lease
                .spec
                .as_ref()
                .and_then(|s| s.holder_identity.as_ref())
                .is_some_and(|holder| serde_json::from_str::<Allocation>(holder)
                    .is_ok_and(|c| Some(c.microvm_uid) == microvm.uid()))),
            "interrupted slot claim must be recovered before deleting the agent"
        );
    }
    context.leader()?;
    if !enrolled {
        context.authorization.release_reservation(microvm).await?;
    }
    if !unclaimed && let Some(slot) = &microvm.spec.slot {
        ensure!(
            Api::<PersistentVolumeClaim>::namespaced(client.clone(), namespace)
                .get_opt(&slot.pvc_name)
                .await?
                .is_none(),
            "retained home deletion is still pending; keep quota and finalizer"
        );
        context.leader()?;
        context.authorization.complete_removal(microvm).await?;
    }
    let current = api.get(&microvm.name_any()).await?;
    ensure!(
        current.uid() == microvm.uid(),
        "agent replaced during deletion"
    );
    let finalizers: Vec<_> = current
        .finalizers()
        .iter()
        .filter(|f| f.as_str() != FINALIZER_NAME)
        .collect();
    context.leader()?;
    api.patch(
        &current.name_any(),
        &PatchParams::default(),
        &Patch::Merge(json!({
            "metadata": {"resourceVersion": current.resource_version(), "finalizers": finalizers}
        })),
    )
    .await?;
    Ok(())
}

async fn release_unclaimed_slot(
    client: &Client,
    namespace: &str,
    microvm: &MicroVM,
    slot: &MicroVMSlot,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<bool> {
    let leases = Api::<Lease>::namespaced(client.clone(), namespace);
    let mut lease = leases.get(&slot.name).await?;
    let holder = lease
        .spec
        .as_ref()
        .and_then(|spec| spec.holder_identity.as_deref())
        .map(serde_json::from_str::<Allocation>)
        .transpose()?;
    let expected = allocation_for(microvm)?;
    if holder.as_ref() == Some(&expected) {
        return Ok(false);
    }
    ensure!(
        microvm
            .status
            .as_ref()
            .is_none_or(|status| status.pod_uid.is_none() && status.pvc_name.is_none()),
        "active slot claim changed; retain owner and disks"
    );
    if let Some(holder) = holder {
        ensure!(
            holder.epoch > slot.epoch
                || (holder.epoch == slot.epoch && holder.microvm_uid != expected.microvm_uid),
            "slot is claimed by another agent"
        );
        // Another UID at this epoch won the claim CAS; a later epoch follows cancellation.
        return Ok(true);
    }
    ensure_asset_owner(&lease.metadata, None)?;
    let spec = lease.spec.get_or_insert_default();
    let epoch = u64::try_from(spec.lease_transitions.unwrap_or_default())?;
    ensure!(
        epoch == slot.epoch || epoch.checked_add(1) == Some(slot.epoch),
        "slot candidate epoch changed"
    );
    if epoch != slot.epoch {
        // CAS against a concurrent claim, then make its stale candidate unusable.
        spec.lease_transitions = Some(i32::try_from(slot.epoch)?);
        leadership.fence()?;
        leases
            .replace(&slot.name, &PostParams::default(), &lease)
            .await?;
    }
    Ok(true)
}

fn delete_uid(uid: &str) -> DeleteParams {
    DeleteParams {
        preconditions: Some(Preconditions {
            uid: Some(uid.into()),
            ..Default::default()
        }),
        ..Default::default()
    }
}

fn delete_metadata(metadata: &kube::api::ObjectMeta) -> anyhow::Result<DeleteParams> {
    let mut parameters = delete_uid(metadata.uid.as_deref().context("resource has no UID")?);
    parameters
        .preconditions
        .as_mut()
        .expect("UID precondition")
        .resource_version = Some(
        metadata
            .resource_version
            .clone()
            .context("resource has no version")?,
    );
    Ok(parameters)
}

fn ensure_asset_owner(
    metadata: &kube::api::ObjectMeta,
    owner: Option<&MicroVM>,
) -> anyhow::Result<()> {
    match owner {
        Some(owner) => ensure_adoptable(metadata, owner),
        None => {
            ensure!(
                metadata.owner_references.as_ref().is_none_or(Vec::is_empty),
                "prepared slot asset was adopted; refusing retirement"
            );
            Ok(())
        }
    }
}

async fn delete_slot_assets(
    client: &Client,
    namespace: &str,
    slot: &MicroVMSlot,
    owner: Option<&MicroVM>,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<()> {
    let pods = Api::<Pod>::namespaced(client.clone(), namespace);
    if let Some(pod) = pods.get_opt(&slot.name).await? {
        ensure!(
            pod.uid().as_ref() == Some(&slot.pod_uid),
            "slot Pod replaced during deletion"
        );
        ensure_asset_owner(&pod.metadata, owner)?;
        if pod.metadata.deletion_timestamp.is_none() {
            leadership.fence()?;
            pods.delete(&slot.name, &delete_metadata(&pod.metadata)?)
                .await?;
        }
        tokio::time::timeout(
            Duration::from_secs(30),
            kube::runtime::wait::await_condition(
                pods,
                &slot.name,
                kube::runtime::wait::conditions::is_deleted(&slot.pod_uid),
            ),
        )
        .await
        .context("slot Pod deletion is still pending; retain its home")??;
    }
    let homes = Api::<PersistentVolumeClaim>::namespaced(client.clone(), namespace);
    if let Some(home) = homes.get_opt(&slot.pvc_name).await? {
        ensure!(
            home.uid().as_ref() == Some(&slot.pvc_uid),
            "home replaced during deletion"
        );
        ensure_asset_owner(&home.metadata, owner)?;
        leadership.fence()?;
        homes
            .delete(&slot.pvc_name, &delete_metadata(&home.metadata)?)
            .await?;
    }
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    let name = pod::bootstrap_secret_name(&slot.name);
    if let Some(secret) = secrets.get_opt(&name).await? {
        ensure_asset_owner(&secret.metadata, owner)?;
        leadership.fence()?;
        secrets
            .delete(&name, &delete_metadata(&secret.metadata)?)
            .await?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AssetDeletion {
    Pending,
    Complete,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SlotMaintenance {
    Active,
    Retired,
}

async fn advance_retirement_assets(
    client: &Client,
    namespace: &str,
    slot: &MicroVMSlot,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<AssetDeletion> {
    let pods = Api::<Pod>::namespaced(client.clone(), namespace);
    if let Some(pod) = pods.get_opt(&slot.name).await? {
        ensure!(
            pod.uid().as_ref() == Some(&slot.pod_uid),
            "slot Pod replaced during deletion"
        );
        ensure_asset_owner(&pod.metadata, None)?;
        if pod.metadata.deletion_timestamp.is_none() {
            leadership.fence()?;
            pods.delete(&slot.name, &delete_metadata(&pod.metadata)?)
                .await?;
        }
        return Ok(AssetDeletion::Pending);
    }
    let homes = Api::<PersistentVolumeClaim>::namespaced(client.clone(), namespace);
    if let Some(home) = homes.get_opt(&slot.pvc_name).await? {
        ensure!(
            home.uid().as_ref() == Some(&slot.pvc_uid),
            "home replaced during deletion"
        );
        ensure_asset_owner(&home.metadata, None)?;
        if home.metadata.deletion_timestamp.is_none() {
            leadership.fence()?;
            homes
                .delete(&slot.pvc_name, &delete_metadata(&home.metadata)?)
                .await?;
        }
        return Ok(AssetDeletion::Pending);
    }
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    let name = pod::bootstrap_secret_name(&slot.name);
    if let Some(secret) = secrets.get_opt(&name).await? {
        ensure_asset_owner(&secret.metadata, None)?;
        if secret.metadata.deletion_timestamp.is_none() {
            leadership.fence()?;
            secrets
                .delete(&name, &delete_metadata(&secret.metadata)?)
                .await?;
        }
    }
    Ok(AssetDeletion::Complete)
}

#[tracing::instrument(
    name = "controller.pool.maintain",
    skip_all,
    err,
    fields(operation = "controller.pool.maintain")
)]
async fn maintain_pool(context: &ControllerContext) -> anyhow::Result<()> {
    context.leader()?;
    let leases = Api::<Lease>::namespaced(context.client.clone(), &context.namespace);
    let list = leases
        .list(&ListParams::default().labels(SLOT_SELECTOR))
        .await?;
    let mut active_slots = list.items.len();
    for lease in &list.items {
        context.leader()?;
        match maintain_slot(context, lease).await {
            Ok(SlotMaintenance::Active) => {}
            Ok(SlotMaintenance::Retired) => {
                active_slots = active_slots.saturating_sub(1);
            }
            Err(error) => {
                tracing::error!(operation = "controller.slot.maintain", slot = lease.name_any(), error = %error, "slot preparation or retirement failed");
            }
        }
    }
    for _ in active_slots..SLOT_COUNT {
        context.leader()?;
        let name = format!("tengri-slot-{}", uuid::Uuid::new_v4().simple());
        let lease = Lease {
            metadata: pod::metadata(&context.namespace, &name),
            spec: Some(Default::default()),
        };
        let lease = leases.create(&PostParams::default(), &lease).await?;
        prepare_slot(context, &lease).await?;
    }
    Ok(())
}

async fn maintain_slot(
    context: &ControllerContext,
    lease: &Lease,
) -> anyhow::Result<SlotMaintenance> {
    if lease.annotations().contains_key(RETIRING_ANNOTATION) {
        return retire_slot(context, lease).await;
    }
    if let Some(holder) = lease.spec.as_ref().and_then(|s| s.holder_identity.as_ref()) {
        if let Some(uid) = lease.annotations().get(POD_UID_ANNOTATION) {
            let allocation: Allocation = serde_json::from_str(holder)?;
            let pods = Api::<Pod>::namespaced(context.client.clone(), &context.namespace);
            let pod = pods.get(&lease.name_any()).await?;
            ensure!(
                pod.uid().as_ref() == Some(uid),
                "claimed slot Pod was replaced"
            );
            ensure!(
                pod.metadata
                    .owner_references
                    .as_ref()
                    .is_some_and(|owners| owners.iter().any(|owner| owner.uid
                        == allocation.microvm_uid
                        && owner.name == allocation.microvm_id
                        && owner.kind == "MicroVM"
                        && owner.controller == Some(true))),
                "claimed slot Pod ownership changed"
            );
            if classify_terminal_pod(&pod).is_some() || pod_phase_is_unknown(&pod) {
                return Ok(SlotMaintenance::Active);
            }
            let supervisor = pod
                .spec
                .as_ref()
                .and_then(|spec| {
                    spec.containers
                        .iter()
                        .find(|container| container.name == "supervisor")
                })
                .context("claimed slot has no supervisor")?;
            if supervisor.image.as_deref() != Some(context.runtime_image.as_ref()) {
                update_slot_image(
                    &context.client,
                    &context.namespace,
                    &pod,
                    "supervisor",
                    &context.runtime_image,
                    context.leader()?,
                )
                .await?;
            }
        }
        prepare_slot(context, lease).await?;
        return Ok(SlotMaintenance::Active);
    }
    if let Some(uid) = lease.annotations().get(POD_UID_ANNOTATION) {
        let pod = Api::<Pod>::namespaced(context.client.clone(), &context.namespace)
            .get(&lease.name_any())
            .await?;
        ensure!(
            pod.uid().as_ref() == Some(uid),
            "prepared slot Pod was replaced"
        );
        if let Some(terminal) = classify_terminal_pod(&pod) {
            ensure!(
                terminal.is_proven_terminated(),
                "unclaimed slot Pod is terminal ({}) without positive container termination proof; retaining home until fenced",
                terminal.phase()
            );
            ensure_asset_owner(&pod.metadata, None)?;
            let reserved = reserve_slot_retirement(context, lease).await?;
            return retire_slot(context, &reserved).await;
        }
        ensure!(
            !pod_phase_is_unknown(&pod),
            "unclaimed slot Pod phase is Unknown; retaining home until confirmed"
        );
        if spare_slot_is_starting(&pod) {
            return Ok(SlotMaintenance::Active);
        }
        let image = lease
            .annotations()
            .get(IMAGE_ANNOTATION)
            .context("slot has no image")?;
        let status = SlotClient::new(
            &context.identity,
            &context.namespace,
            &pod,
            lease
                .annotations()
                .get(HOME_UID_ANNOTATION)
                .context("slot has no home UID")?,
            image,
        )?
        .status()
        .await?;
        let unused = matches!(
            status.state,
            SlotState::Vacant { .. } | SlotState::Failed { claim: None, .. }
        );
        let runtime = pod
            .spec
            .as_ref()
            .and_then(|s| s.containers.iter().find(|c| c.name == "runner"))
            .and_then(|c| c.image.as_deref());
        if unused
            && (image.as_str() != context.guest_image.as_ref()
                || runtime != Some(context.runtime_image.as_ref())
                || matches!(status.state, SlotState::Failed { .. }))
        {
            ensure_asset_owner(&pod.metadata, None)?;
            let reserved = reserve_slot_retirement(context, lease).await?;
            return retire_slot(context, &reserved).await;
        }
    }
    prepare_slot(context, lease).await?;
    Ok(SlotMaintenance::Active)
}

async fn reserve_slot_retirement(
    context: &ControllerContext,
    lease: &Lease,
) -> anyhow::Result<Lease> {
    let claim = Allocation {
        microvm_id: lease.name_any(),
        microvm_uid: lease.uid().context("Lease has no UID")?,
        epoch: u64::try_from(
            lease
                .spec
                .as_ref()
                .and_then(|s| s.lease_transitions)
                .unwrap_or_default(),
        )?
        .checked_add(1)
        .context("slot epoch exhausted")?,
    };
    let mut reserved = lease.clone();
    let spec = reserved.spec.get_or_insert_default();
    spec.holder_identity = Some(serde_json::to_string(&claim)?);
    spec.lease_transitions = Some(i32::try_from(claim.epoch)?);
    reserved
        .annotations_mut()
        .insert(RETIRING_ANNOTATION.into(), claim.microvm_uid.clone());
    context.leader()?;
    Api::<Lease>::namespaced(context.client.clone(), &context.namespace)
        .replace(&lease.name_any(), &PostParams::default(), &reserved)
        .await
        .map_err(Into::into)
}

async fn update_slot_image(
    client: &Client,
    namespace: &str,
    pod: &Pod,
    container: &str,
    image: &str,
    leadership: &crate::leadership::Guard,
) -> anyhow::Result<()> {
    leadership.fence()?;
    Api::<Pod>::namespaced(client.clone(), namespace)
        .patch(&pod.name_any(), &PatchParams::default(), &Patch::Strategic(json!({
            "metadata": {"uid": pod.uid().context("slot Pod has no UID")?, "resourceVersion": pod.resource_version().context("slot Pod has no version")?},
            "spec": {"containers": [{"name": container, "image": image}]}
        }))).await?;
    Ok(())
}

fn spare_slot_is_starting(pod: &Pod) -> bool {
    let now = k8s_openapi::jiff::Timestamp::now().as_millisecond();
    let Some(created) = &pod.metadata.creation_timestamp else {
        return false;
    };
    if !(0..SPARE_POD_STARTUP_TIMEOUT.as_millis() as i64)
        .contains(&now.saturating_sub(created.0.as_millisecond()))
    {
        return false;
    }
    let Some(status) = &pod.status else {
        return true;
    };
    if matches!(
        status.phase.as_deref(),
        Some("Failed" | "Succeeded" | "Unknown")
    ) {
        return false;
    }
    let supervisor = status.container_statuses.as_ref().and_then(|containers| {
        containers
            .iter()
            .find(|container| container.name == "supervisor")
    });
    if let Some(state) = supervisor.and_then(|container| container.state.as_ref()) {
        if state.terminated.is_some() {
            return false;
        }
        if let Some(waiting) = &state.waiting
            && !matches!(
                waiting.reason.as_deref(),
                None | Some("ContainerCreating" | "PodInitializing")
            )
        {
            return false;
        }
    }
    if status.pod_ip.is_none() {
        return true;
    }
    let Some(supervisor) = supervisor else {
        return true;
    };
    if supervisor.ready {
        return false;
    }
    let started = supervisor
        .state
        .as_ref()
        .and_then(|state| state.running.as_ref())
        .and_then(|running| running.started_at.as_ref());
    let Some(started) = started else {
        return true;
    };
    let grace =
        Duration::from_millis(REPLAY_STARTUP_FENCE_MS) + crate::slot::supervisor::READINESS_TIMEOUT;
    (0..grace.as_millis() as i64).contains(&now.saturating_sub(started.0.as_millisecond()))
}

async fn retire_slot(
    context: &ControllerContext,
    lease: &Lease,
) -> anyhow::Result<SlotMaintenance> {
    let leases = Api::<Lease>::namespaced(context.client.clone(), &context.namespace);
    let claim: Allocation = serde_json::from_str(
        lease
            .spec
            .as_ref()
            .and_then(|s| s.holder_identity.as_deref())
            .context("retiring slot has no claim")?,
    )?;
    ensure!(
        lease.annotations().get(RETIRING_ANNOTATION) == Some(&claim.microvm_uid)
            && lease.uid().as_ref() == Some(&claim.microvm_uid)
            && claim.microvm_id == lease.name_any(),
        "retiring slot claim changed"
    );
    let slot = binding_for(lease, &claim)?;
    if !has_pod_termination_receipt(lease.annotations(), Some(&slot.pod_uid)) {
        let pod = Api::<Pod>::namespaced(context.client.clone(), &context.namespace)
            .get(&slot.name)
            .await?;
        ensure!(
            pod.uid().as_ref() == Some(&slot.pod_uid),
            "retiring slot Pod changed"
        );
        ensure_asset_owner(&pod.metadata, None)?;
        let receipt_annotation = match classify_terminal_pod(&pod) {
            Some(evidence) if evidence.is_proven_terminated() => TERMINAL_POD_ANNOTATION,
            Some(evidence) => {
                anyhow::bail!(
                    "retiring slot Pod is terminal ({}) without positive container termination proof; retaining home",
                    evidence.phase()
                );
            }
            None => {
                ensure!(
                    !pod_phase_is_unknown(&pod),
                    "retiring slot Pod phase is Unknown; retaining home"
                );
                let status = SlotClient::new(
                    &context.identity,
                    &context.namespace,
                    &pod,
                    &slot.pvc_uid,
                    lease
                        .annotations()
                        .get(IMAGE_ANNOTATION)
                        .context("retiring slot has no image")?,
                )?
                .stop(&claim, context.leader()?.fence()?)
                .await?;
                ensure!(
                    matches!(status.state, SlotState::Stopped { .. }),
                    "prepared VMM stop is unproven"
                );
                STOPPED_POD_ANNOTATION
            }
        };
        context.leader()?;
        leases
            .patch(
                &slot.name,
                &PatchParams::default(),
                &Patch::Merge(json!({
                    "metadata": {
                        "resourceVersion": lease.resource_version(),
                        "annotations": {receipt_annotation: slot.pod_uid}
                    }
                })),
            )
            .await?;
    }
    if advance_retirement_assets(
        &context.client,
        &context.namespace,
        &slot,
        context.leader()?,
    )
    .await?
        == AssetDeletion::Pending
    {
        return Ok(SlotMaintenance::Active);
    }
    let current = leases.get(&slot.name).await?;
    ensure!(
        current
            .spec
            .as_ref()
            .and_then(|s| s.holder_identity.as_ref())
            == lease.spec.as_ref().and_then(|s| s.holder_identity.as_ref())
            && has_pod_termination_receipt(current.annotations(), Some(&slot.pod_uid)),
        "retirement claim changed"
    );
    context.leader()?;
    leases
        .delete(&slot.name, &delete_metadata(&current.metadata)?)
        .await?;
    Ok(SlotMaintenance::Retired)
}

async fn prepare_slot(context: &ControllerContext, lease: &Lease) -> anyhow::Result<()> {
    if lease
        .spec
        .as_ref()
        .and_then(|s| s.holder_identity.as_ref())
        .is_some()
        && lease.annotations().contains_key(POD_UID_ANNOTATION)
    {
        return Ok(());
    }
    let client = &context.client;
    let namespace = &context.namespace;
    let name = lease.name_any();
    let homes = Api::<PersistentVolumeClaim>::namespaced(client.clone(), namespace);
    let home_name = lease
        .annotations()
        .get(HOME_NAME_ANNOTATION)
        .cloned()
        .unwrap_or_else(|| pod::pvc_name(&name));
    let home = match homes.get_opt(&home_name).await? {
        Some(home) => {
            pod::validate_home(&home)?;
            home
        }
        None => {
            ensure!(
                !lease.annotations().contains_key(HOME_NAME_ANNOTATION),
                "retained home is missing; refusing replacement"
            );
            context.leader()?;
            homes
                .create(&PostParams::default(), &pod::build_pvc(namespace, &name))
                .await?
        }
    };
    ensure!(
        lease
            .annotations()
            .get(HOME_UID_ANNOTATION)
            .is_none_or(|uid| home.uid().as_ref() == Some(uid)),
        "retained home identity changed; refusing replacement"
    );
    let secrets = Api::<Secret>::namespaced(client.clone(), namespace);
    let secret_name = pod::bootstrap_secret_name(&name);
    if secrets.get_opt(&secret_name).await?.is_none() {
        context.leader()?;
        secrets
            .create(&PostParams::default(), &pod::build_secret(namespace, &name))
            .await?;
    }
    let pods = Api::<Pod>::namespaced(client.clone(), namespace);
    let image = lease
        .annotations()
        .get(IMAGE_ANNOTATION)
        .map(String::as_str)
        .unwrap_or(&context.guest_image);
    let pod = match pods.get_opt(&name).await? {
        Some(pod) => pod,
        None => {
            ensure!(
                !lease.annotations().contains_key(POD_UID_ANNOTATION),
                "slot Pod was lost; retain home and require explicit fenced recovery"
            );
            context.leader()?;
            pods.create(
                &PostParams::default(),
                &pod::build_slot_pod(
                    namespace,
                    &name,
                    image,
                    &context.runtime_image,
                    context.architecture,
                    &home,
                ),
            )
            .await?
        }
    };
    ensure!(
        lease
            .annotations()
            .get(POD_UID_ANNOTATION)
            .is_none_or(|uid| pod.uid().as_ref() == Some(uid)),
        "slot Pod identity changed; refusing adoption"
    );
    let mut annotations = lease.annotations().clone();
    annotations.insert(HOME_NAME_ANNOTATION.into(), home.name_any());
    annotations.insert(
        HOME_UID_ANNOTATION.into(),
        home.uid().context("home PVC has no UID")?,
    );
    annotations.insert(
        POD_UID_ANNOTATION.into(),
        pod.uid().context("slot Pod has no UID")?,
    );
    annotations.insert(IMAGE_ANNOTATION.into(), image.into());
    if &annotations != lease.annotations() {
        context.leader()?;
        Api::<Lease>::namespaced(client.clone(), namespace)
            .patch(
                &name,
                &PatchParams::default(),
                &Patch::Merge(json!({"metadata": {
                    "resourceVersion": lease.resource_version(), "annotations": annotations
                }})),
            )
            .await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crd::{MicroVMResources, MicroVMSpec};
    use crate::slot::Claim;
    use http::{Method, Request, Response};
    use kube::client::Body;
    use std::{collections::VecDeque, sync::Mutex};

    struct Exchange {
        method: Method,
        path: &'static str,
        code: u16,
        response: serde_json::Value,
        body: Option<serde_json::Value>,
    }

    fn mock(exchanges: Vec<Exchange>) -> (Client, Arc<Mutex<VecDeque<Exchange>>>) {
        let pending = Arc::new(Mutex::new(VecDeque::from(exchanges)));
        let requests = pending.clone();
        let service = tower::service_fn(move |request: Request<Body>| {
            let exchange = requests
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected Kubernetes request");
            async move {
                assert_eq!(request.method(), exchange.method);
                assert_eq!(request.uri().path(), exchange.path);
                if let Some(expected) = exchange.body {
                    let body: serde_json::Value =
                        serde_json::from_slice(&request.into_body().collect_bytes().await.unwrap())
                            .unwrap();
                    assert_eq!(body, expected);
                }
                Ok::<_, std::io::Error>(
                    Response::builder()
                        .status(exchange.code)
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::to_vec(&exchange.response).unwrap()))
                        .unwrap(),
                )
            }
        });
        (Client::new(service, "tengri"), pending)
    }

    fn agent() -> MicroVM {
        let mut microvm = MicroVM::new(
            "agent-test",
            MicroVMSpec {
                reservation_id: "33333333-3333-4333-8333-333333333333".into(),
                runtime_epoch: "44444444-4444-4444-8444-444444444444".into(),
                policy_version: 0,
                display_name: "test".into(),
                owner_hash: "a".repeat(64),
                desired_state: MicroVMDesiredState::Running,
                image: "guest-image".into(),
                architecture: MicroVMArchitecture::Amd64,
                resources: MicroVMResources::default(),
                power: Default::default(),
                created_at: Utc::now().to_rfc3339(),
                idle_deadline: (Utc::now() + chrono::Duration::hours(1)).to_rfc3339(),
                slot: Some(MicroVMSlot {
                    name: "slot-test".into(),
                    pod_uid: "original-pod".into(),
                    pvc_name: "original-home".into(),
                    pvc_uid: "original-pvc".into(),
                    epoch: 2,
                }),
            },
        );
        microvm.metadata.uid = Some("11111111-1111-4111-8111-111111111111".into());
        microvm.metadata.resource_version = Some("10".into());
        microvm.metadata.generation = Some(2);
        microvm.metadata.finalizers = Some(vec![FINALIZER_NAME.into()]);
        microvm
    }

    #[test]
    fn lifecycle_timing_includes_retries_and_rejects_probe_recovery_or_invalid_clocks() {
        let now = Utc::now();
        let mut microvm = agent();
        microvm.metadata.creation_timestamp =
            Some(k8s_openapi::apimachinery::pkg::apis::meta::v1::Time(
                (now - chrono::Duration::seconds(12))
                    .to_rfc3339()
                    .parse()
                    .unwrap(),
            ));
        microvm.status = None;
        microvm.spec.runtime_epoch.clear();
        let (resume, elapsed) = lifecycle_latency(&microvm, now).unwrap();
        assert!(!resume);
        assert!((12_000..12_002).contains(&elapsed));

        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Sleeping,
            ..Default::default()
        });
        microvm
            .annotations_mut()
            .insert(LIFECYCLE_KIND_ANNOTATION.into(), "resume".into());
        microvm.annotations_mut().insert(
            crate::activity::RESUME_STARTED_AT_ANNOTATION.into(),
            (now - chrono::Duration::seconds(3)).to_rfc3339(),
        );
        assert_eq!(lifecycle_latency(&microvm, now), Some((true, 3_000)));
        microvm.status.as_mut().unwrap().phase = MicroVMPhase::Ready;
        microvm.status.as_mut().unwrap().guest_ready = false;
        assert!(lifecycle_latency(&microvm, now).is_none());

        microvm.status.as_mut().unwrap().phase = MicroVMPhase::Sleeping;
        microvm.annotations_mut().insert(
            crate::activity::RESUME_STARTED_AT_ANNOTATION.into(),
            "invalid".into(),
        );
        assert!(lifecycle_latency(&microvm, now).is_none());
        microvm.annotations_mut().insert(
            crate::activity::RESUME_STARTED_AT_ANNOTATION.into(),
            (now + chrono::Duration::seconds(3)).to_rfc3339(),
        );
        assert!(lifecycle_latency(&microvm, now).is_none());
    }

    #[test]
    fn idle_sleep_is_reported_only_for_the_stopped_epoch_that_claimed_it() {
        let mut vm = agent();
        vm.spec.desired_state = MicroVMDesiredState::Sleeping;
        let pod: Pod = serde_json::from_value(json!({
            "metadata":{"name":"slot-test", "uid":"original-pod"},
            "status":{"podIP":"127.0.0.1"}
        }))
        .unwrap();
        let sleeping = SlotState::Sleeping {
            claim: claim_for(&vm).unwrap(),
            snapshot: crate::slot::Snapshot { generation: 1 },
        };
        assert_eq!(status_for(&vm, &pod, &sleeping, false).conditions.len(), 1);
        let key = crate::activity::ACTIVE_RUN_ANNOTATION.to_string();
        vm.annotations_mut()
            .insert(key.clone(), "idle-sleep/old".into());
        assert_eq!(status_for(&vm, &pod, &sleeping, false).conditions.len(), 1);
        let claim = format!("idle-sleep/{}", vm.spec.runtime_epoch);
        vm.annotations_mut().insert(key, claim);
        let status = status_for(&vm, &pod, &sleeping, false);
        assert_eq!(status.conditions.len(), 2);
        assert_eq!(status.conditions[0].reason, "GuestStopped");
        assert_eq!(status.conditions[1].type_, "AutomaticSleep");
        assert_eq!(status.conditions[1].reason, "IdleTimeout");
        assert_eq!(
            status.conditions[1].last_transition_at,
            status.conditions[0].last_transition_at
        );
        vm.status = Some(status);
        assert_eq!(lifecycle_kind(&vm), "resume");
        assert_eq!(
            status_for(&vm, &pod, &sleeping, false).conditions,
            vm.status.as_ref().unwrap().conditions
        );
        let paused = status_for(&vm, &pod, &sleeping, true);
        assert_eq!(paused.conditions.len(), 1);
        assert_eq!(paused.conditions[0].reason, "AuthorizationPaused");
    }

    #[test]
    fn lifecycle_identity_survives_failed_reconciliation_and_skips_unknown_legacy_state() {
        let now = Utc::now();
        let mut microvm = agent();
        microvm.metadata.creation_timestamp =
            Some(k8s_openapi::apimachinery::pkg::apis::meta::v1::Time(
                (now - chrono::Duration::days(7))
                    .to_rfc3339()
                    .parse()
                    .unwrap(),
            ));
        // Use the real sleep transition, not a hand-written condition: it clears
        // ready_at and must override the preceding boot's persisted identity.
        microvm.spec.desired_state = MicroVMDesiredState::Sleeping;
        microvm
            .annotations_mut()
            .insert(LIFECYCLE_KIND_ANNOTATION.into(), "boot".into());
        let pod: Pod = serde_json::from_value(json!({
            "metadata":{"name":"slot-test", "uid":"original-pod"},
            "status":{"podIP":"127.0.0.1"}
        }))
        .unwrap();
        let sleeping = SlotState::Sleeping {
            claim: claim_for(&microvm).unwrap(),
            snapshot: crate::slot::Snapshot { generation: 1 },
        };
        microvm.status = Some(status_for(&microvm, &pod, &sleeping, false));
        assert!(microvm.status.as_ref().unwrap().ready_at.is_none());
        assert_eq!(
            microvm.status.as_ref().unwrap().conditions[0].reason,
            "GuestStopped"
        );
        assert_eq!(lifecycle_kind(&microvm), "resume");
        microvm
            .annotations_mut()
            .insert(LIFECYCLE_KIND_ANNOTATION.into(), "resume".into());
        microvm.annotations_mut().insert(
            crate::activity::RESUME_STARTED_AT_ANNOTATION.into(),
            (now - chrono::Duration::seconds(4)).to_rfc3339(),
        );
        microvm.status = Some(failure_status(
            &microvm,
            &anyhow::anyhow!("supervisor response unavailable"),
        ));
        assert_eq!(microvm.status.as_ref().unwrap().phase, MicroVMPhase::Failed);
        assert_eq!(lifecycle_kind(&microvm), "resume");
        assert_eq!(lifecycle_latency(&microvm, now), Some((true, 4_000)));

        microvm.status.as_mut().unwrap().ready_at =
            Some((now - chrono::Duration::seconds(1)).to_rfc3339());
        assert!(
            lifecycle_latency(&microvm, now).is_none(),
            "already completed attempt cannot be counted twice"
        );
        microvm.status.as_mut().unwrap().ready_at = None;
        microvm.annotations_mut().remove(LIFECYCLE_KIND_ANNOTATION);
        assert_eq!(lifecycle_kind(&microvm), "unknown");
        assert!(lifecycle_latency(&microvm, now).is_none());

        microvm
            .annotations_mut()
            .insert(LIFECYCLE_KIND_ANNOTATION.into(), "boot".into());
        microvm.metadata.creation_timestamp =
            Some(k8s_openapi::apimachinery::pkg::apis::meta::v1::Time(
                (now - chrono::Duration::seconds(9))
                    .to_rfc3339()
                    .parse()
                    .unwrap(),
            ));
        let (resume, elapsed) = lifecycle_latency(&microvm, now).unwrap();
        assert!(!resume);
        assert!((9_000..9_002).contains(&elapsed));
        microvm
            .annotations_mut()
            .insert(LIFECYCLE_KIND_ANNOTATION.into(), "recovery".into());
        assert!(lifecycle_latency(&microvm, now).is_none());
    }

    #[test]
    fn a_new_runtime_epoch_cannot_reuse_an_awake_runtime_claim() {
        let mut microvm = agent();
        let original = claim_for(&microvm).unwrap();
        let awake = SlotState::Awake { claim: original };
        microvm.spec.runtime_epoch = "55555555-5555-4555-8555-555555555555".into();
        assert!(
            !awake.serves(&claim_for(&microvm).unwrap()),
            "an earlier runtime epoch must not serve the newly authorized incarnation"
        );
    }

    #[test]
    fn a_never_started_workspace_retains_its_home_without_a_runtime_claim() {
        let mut microvm = agent();
        microvm.spec.desired_state = MicroVMDesiredState::Sleeping;
        microvm.spec.runtime_epoch.clear();
        assert!(allocation_for(&microvm).is_ok());
        assert!(claim_for(&microvm).is_err());
        let pod: Pod = serde_json::from_value(json!({
            "metadata":{"name":"slot-test", "uid":"original-pod"},
            "status":{"podIP":"127.0.0.1"}
        }))
        .unwrap();
        let state = SlotState::Vacant {
            snapshot: crate::slot::Snapshot { generation: 1 },
        };
        assert_eq!(
            status_for(&microvm, &pod, &state, false).phase,
            MicroVMPhase::Sleeping
        );
        assert!(state.claim().is_none());
    }

    fn context(client: Client) -> ControllerContext {
        ControllerContext {
            agent_work: AgentWorkMonitor::new(
                crate::guest::GuestPool::new(
                    client.clone(),
                    "tengri",
                    WorkloadIdentity::Fixture(8080),
                ),
                crate::guest::authorization::GuestAuthority::fixture(),
                crate::activity::ActivityTracker::new(client.clone(), "tengri".into()),
            ),
            client,
            namespace: "tengri".into(),
            tickets: TicketStore::new(
                "https://tengri.example".into(),
                Arc::new(crate::control::Database::unconnected_fixture()),
            )
            .unwrap(),
            identity: WorkloadIdentity::Fixture(8080),
            authorization: crate::authz::WorkspaceAuthorization::Fixture,
            guest_image: Arc::from("guest-image"),
            runtime_image: Arc::from("runtime-image"),
            architecture: MicroVMArchitecture::Amd64,
            leadership: Some(crate::leadership::Guard::fixture().1),
        }
    }

    async fn shared_context(client: Client) -> ControllerContext {
        let mut context = context(client);
        context.tickets = TicketStore::new(
            "https://tengri.example".into(),
            Arc::new(crate::control::Database::shared_fixture().await),
        )
        .unwrap();
        context
    }

    fn get(path: &'static str, response: serde_json::Value) -> Exchange {
        Exchange {
            method: Method::GET,
            path,
            code: 200,
            response,
            body: None,
        }
    }

    fn missing(path: &'static str) -> Exchange {
        Exchange {
            method: Method::GET,
            path,
            code: 404,
            response: json!({"apiVersion":"v1", "kind":"Status", "status":"Failure", "reason":"NotFound", "message":"not found", "code":404}),
            body: None,
        }
    }

    fn claimed_upgrade_fixture() -> (Lease, serde_json::Value) {
        let allocation = allocation_for(&agent()).unwrap();
        let lease = serde_json::from_value(json!({
            "apiVersion":"coordination.k8s.io/v1", "kind":"Lease",
            "metadata":{"name":"slot-test","annotations":{POD_UID_ANNOTATION:"original-pod"}},
            "spec":{"holderIdentity":serde_json::to_string(&allocation).unwrap()}
        }))
        .unwrap();
        let pod = json!({
            "apiVersion":"v1", "kind":"Pod",
            "metadata":{"name":"slot-test","uid":"original-pod","resourceVersion":"11","ownerReferences":[{
                "apiVersion":"runtime.proompteng.ai/v1alpha1","kind":"MicroVM",
                "name":allocation.microvm_id,"uid":allocation.microvm_uid,"controller":true
            }]},
            "spec":{"containers":[{"name":"supervisor","image":"old-runtime"},{"name":"runner","image":"old-runtime"}]}
        });
        (lease, pod)
    }

    #[test]
    fn runtime_intent_respects_authority_and_idle_claim_epochs() {
        use RuntimeIntent::*;
        let mut vm = agent();
        let mut authority = crate::ofz::proto::GetWorkspaceStateResponse {
            runtime_epoch: vm.spec.runtime_epoch.clone(),
            state: "active".into(),
            running: true,
            runtime_allowed: true,
            ..Default::default()
        };
        assert_eq!(runtime_intent(&vm, &authority), Run);
        vm.spec.desired_state = MicroVMDesiredState::Sleeping;
        assert_eq!(runtime_intent(&vm, &authority), Resume);
        vm.spec.desired_state = MicroVMDesiredState::Running;
        let claim = format!("idle-sleep/{}", vm.spec.runtime_epoch);
        vm.annotations_mut()
            .insert(crate::activity::ACTIVE_RUN_ANNOTATION.into(), claim);
        assert_eq!(runtime_intent(&vm, &authority), CompleteIdleStop);
        authority.runtime_epoch = "next".into();
        assert_eq!(runtime_intent(&vm, &authority), Resume);
        authority.runtime_allowed = false;
        assert_eq!(runtime_intent(&vm, &authority), Pause);
        authority.state = "quarantined".into();
        assert_eq!(runtime_intent(&vm, &authority), StopAfterSleep);
        authority.running = false;
        assert_eq!(runtime_intent(&vm, &authority), Sleep);
        authority.running = true;
        authority.runtime_epoch = vm.spec.runtime_epoch.clone();
        for state in ["removing", "removed"] {
            authority.state = state.into();
            assert_eq!(runtime_intent(&vm, &authority), Remove);
        }
    }

    #[tokio::test]
    async fn spare_slot_startup_waits_without_contacting_an_unstarted_supervisor() {
        for status in [
            json!({"phase":"Pending"}),
            json!({"phase":"Running","podIP":"127.0.0.1","containerStatuses":[{
                "name":"supervisor","image":"runtime-image","imageID":"runtime-image",
                "ready":false,"restartCount":0,"state":{"running":{"startedAt":Utc::now().to_rfc3339()}}
            }]}),
        ] {
            let lease: Lease = serde_json::from_value(json!({
                "metadata":{"name":"slot-test","annotations":{
                    POD_UID_ANNOTATION:"original-pod", HOME_UID_ANNOTATION:"original-home",
                    IMAGE_ANNOTATION:"guest-image"
                }},"spec":{}
            }))
            .unwrap();
            let (client, pending) = mock(vec![get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({"metadata":{"name":"slot-test","uid":"original-pod","creationTimestamp":Utc::now().to_rfc3339()},"status":status}),
            )]);
            maintain_slot(&context(client), &lease).await.unwrap();
            assert!(pending.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn spare_slot_startup_does_not_hide_failed_pods_or_expired_startup() {
        for (uid, status) in [
            ("replaced-pod", json!({"phase":"Pending"})),
            ("original-pod", json!({"phase":"Failed"})),
            (
                "original-pod",
                json!({"phase":"Running","podIP":"127.0.0.1","containerStatuses":[{
                    "name":"supervisor","image":"runtime-image","imageID":"runtime-image",
                    "ready":false,"restartCount":1,"state":{"waiting":{"reason":"CrashLoopBackOff"}}
                }]}),
            ),
            (
                "original-pod",
                json!({"phase":"Running","podIP":"127.0.0.1","containerStatuses":[{
                    "name":"supervisor","image":"runtime-image","imageID":"runtime-image",
                    "ready":false,"restartCount":0,"state":{"running":{
                        "startedAt":(Utc::now()-chrono::Duration::seconds(20)).to_rfc3339()
                    }}
                }]}),
            ),
        ] {
            let lease: Lease = serde_json::from_value(json!({
                "metadata":{"name":"slot-test","annotations":{
                    POD_UID_ANNOTATION:"original-pod", HOME_UID_ANNOTATION:"original-home",
                    IMAGE_ANNOTATION:"guest-image"
                }},"spec":{}
            }))
            .unwrap();
            let (client, pending) = mock(vec![get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({"metadata":{"name":"slot-test","uid":uid,"creationTimestamp":Utc::now().to_rfc3339()},"status":status}),
            )]);
            assert!(maintain_slot(&context(client), &lease).await.is_err());
            assert!(pending.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn spare_slot_startup_budget_expires_before_network_or_status_arrives() {
        for status in [
            json!({"phase":"Pending"}),
            json!({"phase":"Running","podIP":"127.0.0.1"}),
            json!({"phase":"Running","podIP":"127.0.0.1","containerStatuses":[{
                "name":"supervisor","image":"runtime-image","imageID":"runtime-image",
                "ready":false,"restartCount":10,"state":{"running":{"startedAt":Utc::now().to_rfc3339()}}
            }]}),
        ] {
            let lease: Lease = serde_json::from_value(json!({
                "metadata":{"name":"slot-test","annotations":{
                    POD_UID_ANNOTATION:"original-pod", HOME_UID_ANNOTATION:"original-home",
                    IMAGE_ANNOTATION:"guest-image"
                }},"spec":{}
            }))
            .unwrap();
            let (client, pending) = mock(vec![get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({"metadata":{"name":"slot-test","uid":"original-pod",
                    "creationTimestamp":(Utc::now()-chrono::Duration::minutes(5)).to_rfc3339()},"status":status}),
            )]);
            assert!(maintain_slot(&context(client), &lease).await.is_err());
            assert!(pending.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn claimed_supervisor_upgrade_preserves_the_vmm_and_is_idempotent() {
        let (lease, pod) = claimed_upgrade_fixture();
        let mut updated = pod.clone();
        updated["spec"]["containers"][0]["image"] = json!("runtime-image");
        let (client, pending) = mock(vec![
            get("/api/v1/namespaces/tengri/pods/slot-test", pod),
            Exchange {
                method: Method::PATCH,
                path: "/api/v1/namespaces/tengri/pods/slot-test",
                code: 200,
                body: Some(
                    json!({"metadata":{"uid":"original-pod","resourceVersion":"11"},
                    "spec":{"containers":[{"name":"supervisor","image":"runtime-image"}]}}),
                ),
                response: updated.clone(),
            },
            get("/api/v1/namespaces/tengri/pods/slot-test", updated),
        ]);
        let context = context(client);
        maintain_slot(&context, &lease).await.unwrap();
        maintain_slot(&context, &lease).await.unwrap();
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn claimed_supervisor_upgrade_rejects_replaced_pods_and_changed_owners() {
        for changed_owner in [false, true] {
            let (lease, mut pod) = claimed_upgrade_fixture();
            if changed_owner {
                pod["metadata"]["ownerReferences"][0]["uid"] = json!("another-owner");
            } else {
                pod["metadata"]["uid"] = json!("another-pod");
            }
            let (client, pending) =
                mock(vec![get("/api/v1/namespaces/tengri/pods/slot-test", pod)]);
            assert!(maintain_slot(&context(client), &lease).await.is_err());
            assert!(pending.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn expired_reservation_is_deleted_before_any_slot_is_claimed() {
        let mut microvm = agent();
        microvm.spec.slot = None;
        let mut deleting = microvm.clone();
        deleting.metadata.deletion_timestamp =
            Some(k8s_openapi::apimachinery::pkg::apis::meta::v1::Time(
                k8s_openapi::jiff::Timestamp::now(),
            ));
        let (client, pending) = mock(vec![
            Exchange {
                method: Method::DELETE,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                code: 200,
                response: json!(deleting),
                body: Some(json!({"preconditions":{"uid":microvm.uid(),"resourceVersion":"10"}})),
            },
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                json!(deleting),
            ),
        ]);
        let mut context = context(client);
        context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(
            std::sync::atomic::AtomicU8::new(5),
        ));
        let result = converge(&context, &microvm, context.leader().unwrap())
            .await
            .unwrap();
        assert!(result.metadata.deletion_timestamp.is_some());
        assert!(result.spec.slot.is_none());
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn idle_sleep_reservation_survives_reconciliation_without_reprobing_or_restoring() {
        for (mode, desired) in [
            (6, MicroVMDesiredState::Running),
            (6, MicroVMDesiredState::Sleeping),
            (10, MicroVMDesiredState::Running),
            (10, MicroVMDesiredState::Sleeping),
        ] {
            let mut microvm = agent();
            microvm.spec.desired_state = desired;
            microvm.status = Some(MicroVMStatus {
                pod_uid: Some("original-pod".into()),
                ..Default::default()
            });
            microvm.spec.idle_deadline = (Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
            microvm.metadata.annotations.get_or_insert_default().insert(
                crate::activity::ACTIVE_RUN_ANNOTATION.into(),
                format!("idle-sleep/{}", microvm.spec.runtime_epoch),
            );
            let allocation = claim_for(&microvm).unwrap().allocation();
            let lease = json!({"apiVersion":"coordination.k8s.io/v1","kind":"Lease",
                "metadata":{"name":"slot-test","annotations":{POD_UID_ANNOTATION:"original-pod",HOME_UID_ANNOTATION:"original-pvc",HOME_NAME_ANNOTATION:"original-home"}},
                "spec":{"holderIdentity":serde_json::to_string(&allocation).unwrap()}});
            let (client, pending) = mock(vec![
                get(
                    "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    lease,
                ),
                get(
                    "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                    json!(microvm),
                ),
            ]);
            let mut context = context(client);
            let authority = Arc::new(std::sync::atomic::AtomicU8::new(mode));
            context.authorization =
                crate::authz::WorkspaceAuthorization::ControlledFixture(authority.clone());
            let result = converge(&context, &microvm, context.leader().unwrap()).await;
            assert!(crate::activity::has_idle_sleep_claim(&result.unwrap()));
            assert!(pending.lock().unwrap().is_empty());
            assert_eq!(
                authority.load(std::sync::atomic::Ordering::SeqCst),
                11,
                "committed idle sleep must clear the run intent even during an authorization pause"
            );
        }
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_authorization_pause_preserves_run_intent_but_quarantine_still_stops_it()
     {
        use crate::slot::runner::SlotStatus;
        use axum::{
            Json, Router,
            routing::{get as route_get, post},
        };
        use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

        for (mode, expected) in [(10, 10), (12, 11)] {
            let authority = Arc::new(AtomicU8::new(mode));
            let sleeps = Arc::new(AtomicUsize::new(0));
            let mut microvm = agent();
            microvm.spec.desired_state = MicroVMDesiredState::Sleeping;
            microvm.status = Some(MicroVMStatus {
                pod_uid: Some("original-pod".into()),
                ..Default::default()
            });
            let claim = claim_for(&microvm).unwrap();
            let awake = SlotStatus {
                identity: crate::slot::SlotIdentity {
                    pod_uid: "original-pod".into(),
                    pvc_uid: "original-pvc".into(),
                    image: "guest-image".into(),
                    kernel_sha256: "fixture-kernel".into(),
                    firecracker_version: crate::slot::FIRECRACKER_VERSION.into(),
                    cpu: "fixture-cpu".into(),
                },
                state: SlotState::Awake {
                    claim: claim.clone(),
                },
            };
            let mut stopped = awake.clone();
            stopped.state = SlotState::Sleeping {
                claim: claim.clone(),
                snapshot: crate::slot::Snapshot { generation: 1 },
            };
            let calls = sleeps.clone();
            let router = Router::new()
                .route("/slot/fence", post(|| async { axum::http::StatusCode::OK }))
                .route(
                    "/slot/status",
                    route_get(move || {
                        let status = awake.clone();
                        async move { Json(status) }
                    }),
                )
                .route(
                    "/slot/sleep",
                    post(move |Json(requested): Json<Claim>| {
                        assert_eq!(requested, claim);
                        calls.fetch_add(1, Ordering::SeqCst);
                        let status = stopped.clone();
                        async move { Json(status) }
                    }),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let allocation = claim_for(&microvm).unwrap().allocation();
            let lease = json!({"apiVersion":"coordination.k8s.io/v1","kind":"Lease",
                "metadata":{"name":"slot-test","annotations":{POD_UID_ANNOTATION:"original-pod",HOME_UID_ANNOTATION:"original-pvc",HOME_NAME_ANNOTATION:"original-home"}},
                "spec":{"holderIdentity":serde_json::to_string(&allocation).unwrap()}});
            let (client, pending) = mock(vec![
                get(
                    "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    lease,
                ),
                get(
                    "/api/v1/namespaces/tengri/pods/slot-test",
                    json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":"slot-test","uid":"original-pod"},"status":{"podIP":"127.0.0.1"}}),
                ),
                get(
                    "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                    json!(microvm),
                ),
                Exchange {
                    method: Method::PATCH,
                    path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
                    code: 200,
                    response: json!(microvm),
                    body: None,
                },
            ]);
            let mut context = shared_context(client).await;
            context.identity = WorkloadIdentity::Fixture(port);
            context.authorization =
                crate::authz::WorkspaceAuthorization::ControlledFixture(authority.clone());
            converge(&context, &microvm, context.leader().unwrap())
                .await
                .unwrap();
            server.abort();
            assert_eq!(
                sleeps.load(Ordering::SeqCst),
                1,
                "denied execution must be stopped"
            );
            assert_eq!(
                authority.load(Ordering::SeqCst),
                expected,
                "temporary denial must preserve running intent; quarantine must clear it"
            );
            assert!(pending.lock().unwrap().is_empty());
            if mode == 10 {
                let mut paused = microvm.clone();
                let stopped = SlotState::Sleeping {
                    claim: claim_for(&paused).unwrap(),
                    snapshot: crate::slot::Snapshot { generation: 1 },
                };
                let status = status_for(&paused, &Pod::default(), &stopped, true);
                assert_eq!(status.phase, MicroVMPhase::Sleeping);
                assert_eq!(status.conditions[0].reason, "AuthorizationPaused");
                paused.status = Some(status);
                authority.store(6, Ordering::SeqCst);
                let mut resuming = paused.clone();
                resuming.spec.desired_state = MicroVMDesiredState::Running;
                resuming.metadata.generation = Some(3);
                let restored_claim = claim_for(&resuming).unwrap();
                let sleeping_status = SlotStatus {
                    identity: crate::slot::SlotIdentity {
                        pod_uid: "original-pod".into(),
                        pvc_uid: "original-pvc".into(),
                        image: "guest-image".into(),
                        kernel_sha256: "fixture-kernel".into(),
                        firecracker_version: crate::slot::FIRECRACKER_VERSION.into(),
                        cpu: "fixture-cpu".into(),
                    },
                    state: SlotState::Sleeping {
                        claim: restored_claim.clone(),
                        snapshot: crate::slot::Snapshot { generation: 1 },
                    },
                };
                let mut resumed_status = sleeping_status.clone();
                resumed_status.state = SlotState::Awake {
                    claim: restored_claim,
                };
                let recovery_restores = Arc::new(AtomicUsize::new(0));
                let recovery_restore_calls = recovery_restores.clone();
                let recovery_router = Router::new()
                    .route("/slot/fence", post(|| async { axum::http::StatusCode::OK }))
                    .route(
                        "/slot/status",
                        route_get(move || {
                            let status = sleeping_status.clone();
                            async move { Json(status) }
                        }),
                    )
                    .route(
                        "/slot/restore",
                        post(move || {
                            recovery_restore_calls.fetch_add(1, Ordering::SeqCst);
                            let status = resumed_status.clone();
                            async move { Json(status) }
                        }),
                    );
                let recovery_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let recovery_port = recovery_listener.local_addr().unwrap().port();
                let recovery_server = tokio::spawn(async move {
                    axum::serve(recovery_listener, recovery_router)
                        .await
                        .unwrap()
                });
                let lease = json!({"apiVersion":"coordination.k8s.io/v1","kind":"Lease",
                    "metadata":{"name":"slot-test","annotations":{POD_UID_ANNOTATION:"original-pod",HOME_UID_ANNOTATION:"original-pvc",HOME_NAME_ANNOTATION:"original-home"}},
                    "spec":{"holderIdentity":serde_json::to_string(&allocation).unwrap()}});
                let (client, pending) = mock(vec![
                    get(
                        "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                        lease,
                    ),
                    Exchange {
                        method: Method::PATCH,
                        path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                        code: 200,
                        response: json!(resuming),
                        body: None,
                    },
                    get(
                        "/api/v1/namespaces/tengri/pods/slot-test",
                        json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":"slot-test","uid":"original-pod"},"status":{"podIP":"127.0.0.1"}}),
                    ),
                    get(
                        "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                        json!(resuming),
                    ),
                    Exchange {
                        method: Method::PATCH,
                        path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
                        code: 200,
                        response: json!(resuming),
                        body: None,
                    },
                ]);
                let mut recovered_context = self::context(client);
                recovered_context.identity = WorkloadIdentity::Fixture(recovery_port);
                recovered_context.authorization =
                    crate::authz::WorkspaceAuthorization::ControlledFixture(authority);
                let recovered = converge(
                    &recovered_context,
                    &paused,
                    recovered_context.leader().unwrap(),
                )
                .await
                .unwrap();
                recovery_server.abort();
                assert_eq!(recovery_restores.load(Ordering::SeqCst), 1);
                assert_eq!(recovered.spec.desired_state, MicroVMDesiredState::Running);
                assert_eq!(recovered.spec.runtime_epoch, paused.spec.runtime_epoch);
                assert!(pending.lock().unwrap().is_empty());
            }
        }
    }

    #[tokio::test]
    async fn restore_rechecks_authority_after_a_slow_slot_status() {
        use crate::slot::runner::SlotStatus;
        use axum::{
            Json, Router,
            routing::{get as route_get, post},
        };
        use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

        #[derive(Clone, Copy)]
        enum ObservedSlot {
            Sleeping,
            PreviousAwake,
            Preparing,
            Failed,
            TimedOut,
            TimedOutWithOldRunner,
            Stopped,
        }
        use ObservedSlot::*;

        for (after_status, observed_slot) in [
            (7, Sleeping),
            (8, Sleeping),
            (9, Sleeping),
            (6, Sleeping),
            (6, PreviousAwake),
            (6, Preparing),
            (6, Failed),
            (6, TimedOut),
            (6, TimedOutWithOldRunner),
            (7, TimedOut),
            (6, Stopped),
        ] {
            let old_awake = matches!(observed_slot, PreviousAwake);
            let mode = Arc::new(AtomicU8::new(6));
            let restores = Arc::new(AtomicUsize::new(0));
            let sleeps = Arc::new(AtomicUsize::new(0));
            let mut microvm = agent();
            microvm.status = Some(MicroVMStatus {
                pod_uid: Some("original-pod".into()),
                ..Default::default()
            });
            let claim = claim_for(&microvm).unwrap();
            let mut previous = claim.clone();
            if old_awake {
                previous.runtime_epoch = "33333333-3333-4333-8333-333333333333".into();
            }
            let status = SlotStatus {
                identity: crate::slot::SlotIdentity {
                    pod_uid: "original-pod".into(),
                    pvc_uid: "original-pvc".into(),
                    image: "guest-image".into(),
                    kernel_sha256: "fixture-kernel".into(),
                    firecracker_version: crate::slot::FIRECRACKER_VERSION.into(),
                    cpu: "fixture-cpu".into(),
                },
                state: match observed_slot {
                    Preparing => SlotState::Preparing,
                    Failed => SlotState::Failed {
                        claim: Some(claim.clone()),
                        message: "disk flush failed".into(),
                    },
                    TimedOut | TimedOutWithOldRunner => SlotState::Failed {
                        claim: Some(claim.clone()),
                        message: crate::slot::GUEST_LIFECYCLE_TIMEOUT.into(),
                    },
                    Stopped => SlotState::Stopped {
                        claim: claim.clone(),
                    },
                    PreviousAwake => SlotState::Awake {
                        claim: previous.clone(),
                    },
                    Sleeping => SlotState::Sleeping {
                        claim: previous.clone(),
                        snapshot: crate::slot::Snapshot { generation: 1 },
                    },
                },
            };
            let before_restore = status.clone();
            let mut stopped = status.clone();
            stopped.state = SlotState::Sleeping {
                claim: previous.clone(),
                snapshot: crate::slot::Snapshot { generation: 2 },
            };
            let sleep_calls = sleeps.clone();
            let changed = mode.clone();
            let mut restored = status;
            restored.state = SlotState::Awake {
                claim: claim.clone(),
            };
            let calls = restores.clone();
            let router = Router::new()
                .route("/slot/fence", post(|| async { axum::http::StatusCode::OK }))
                .route(
                    "/slot/status",
                    route_get(move || {
                        let changed = changed.clone();
                        let status = before_restore.clone();
                        async move {
                            tokio::time::sleep(Duration::from_millis(2100)).await;
                            changed.store(after_status, Ordering::SeqCst);
                            Json(status)
                        }
                    }),
                )
                .route(
                    "/slot/sleep",
                    post(move |Json(requested): Json<Claim>| {
                        assert_eq!(requested, previous);
                        sleep_calls.fetch_add(1, Ordering::SeqCst);
                        let status = stopped.clone();
                        async move { Json(status) }
                    }),
                )
                .route(
                    "/slot/restore",
                    post(move || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        let status = restored.clone();
                        async move { Json(status) }
                    }),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
            let lease = json!({
                "apiVersion":"coordination.k8s.io/v1", "kind":"Lease",
                "metadata":{"name":"slot-test", "annotations":{
                    POD_UID_ANNOTATION:"original-pod", HOME_UID_ANNOTATION:"original-pvc", HOME_NAME_ANNOTATION:"original-home"
                }},
                "spec":{"holderIdentity":serde_json::to_string(&claim.allocation()).unwrap()}
            });
            let runtime_image = "registry.test/tengri@sha256:new";
            let runner_image_id = if matches!(observed_slot, TimedOutWithOldRunner) {
                "registry.test/tengri@sha256:old"
            } else {
                runtime_image
            };
            let (client, pending) = mock(vec![
                get(
                    "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    lease,
                ),
                get(
                    "/api/v1/namespaces/tengri/pods/slot-test",
                    json!({
                        "apiVersion":"v1", "kind":"Pod", "metadata":{"name":"slot-test", "uid":"original-pod"},
                        "spec":{"containers":[{"name":"runner","image":runtime_image}]},
                        "status":{"podIP":"127.0.0.1","containerStatuses":[{
                            "name":"runner","image":runtime_image,"imageID":runner_image_id,
                            "ready":true,"restartCount":1,"state":{"running":{}}
                        }]}
                    }),
                ),
                get(
                    "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                    json!(microvm),
                ),
                Exchange {
                    method: Method::PATCH,
                    path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
                    code: 200,
                    response: json!(microvm),
                    body: None,
                },
            ]);
            let mut context = context(client);
            context.runtime_image = Arc::from(runtime_image);
            context.identity = WorkloadIdentity::Fixture(port);
            context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(mode);
            let result = converge(&context, &microvm, context.leader().unwrap()).await;
            server.abort();
            if after_status == 6 {
                result.expect("fresh unchanged authority must still restore after the initial decision expires");
                assert_eq!(
                    restores.load(Ordering::SeqCst),
                    usize::from(matches!(observed_slot, Sleeping | PreviousAwake | TimedOut)),
                    "a fenced timeout must wait for the new runner even after its image is set in the Pod spec"
                );
                assert_eq!(sleeps.load(Ordering::SeqCst), usize::from(old_awake));
                assert!(pending.lock().unwrap().is_empty());
            } else {
                assert_eq!(
                    restores.load(Ordering::SeqCst),
                    0,
                    "changed or expired authority restored the guest: fixture {after_status}"
                );
                assert!(
                    result
                        .unwrap_err()
                        .to_string()
                        .contains("Ofz runtime authority")
                );
                assert_eq!(pending.lock().unwrap().len(), 2);
            }
        }
    }

    #[tokio::test]
    async fn a_deleting_agent_cannot_start_another_restore() {
        let mut microvm = agent();
        microvm.metadata.deletion_timestamp =
            Some(k8s_openapi::apimachinery::pkg::apis::meta::v1::Time(
                k8s_openapi::jiff::Timestamp::now(),
            ));
        let (client, pending) = mock(vec![]);
        let context = context(client);
        let error = converge(&context, &microvm, context.leader().unwrap())
            .await
            .unwrap_err();
        assert!(error.to_string().contains("agent is terminating"));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn retained_home_cannot_be_replaced_without_explicit_enrollment() {
        let mut microvm = agent();
        microvm.spec.slot = None;
        microvm.status = Some(MicroVMStatus {
            pvc_name: Some("retained-home".into()),
            ..Default::default()
        });
        let (client, pending) = mock(vec![get(
            "/apis/coordination.k8s.io/v1/namespaces/tengri/leases",
            json!({"apiVersion":"coordination.k8s.io/v1", "kind":"LeaseList", "items":[]}),
        )]);
        let error = ensure_slot(
            &client,
            "tengri",
            &microvm,
            &WorkloadIdentity::Fixture(8080),
            &crate::leadership::Guard::fixture().1,
        )
        .await
        .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("retained home requires explicit slot enrollment")
        );
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn failed_authorization_removal_keeps_the_slot_and_home() {
        let (client, pending) = mock(vec![]);
        let mut context = context(client);
        let fixture = crate::authz::tests::OfzFixture::new().await;
        context.authorization = fixture.authorization.clone();
        fixture.mode.store(4, std::sync::atomic::Ordering::SeqCst);
        let error = cleanup(&context, &agent()).await.unwrap_err();
        assert!(error.to_string().contains("remove workspace authorization"));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_deletion_before_claim_fences_the_candidate_and_keeps_prepared_assets()
     {
        let microvm = agent();
        let lease = json!({
            "metadata": {"name":"slot-test", "uid":"lease-uid", "resourceVersion":"20"},
            "spec": {"leaseTransitions":1}
        });
        let fenced = json!({
            "metadata": {"name":"slot-test", "uid":"lease-uid", "resourceVersion":"21"},
            "spec": {"leaseTransitions":2}
        });
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease,
            ),
            Exchange {
                method: Method::PUT,
                path: "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                code: 200,
                response: fenced,
                body: Some(json!({
                    "apiVersion":"coordination.k8s.io/v1", "kind":"Lease",
                    "metadata":{"name":"slot-test", "uid":"lease-uid", "resourceVersion":"20"},
                    "spec":{"leaseTransitions":2}
                })),
            },
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                serde_json::to_value(&microvm).unwrap(),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                code: 200,
                response: serde_json::to_value(&microvm).unwrap(),
                body: Some(json!({"metadata":{"resourceVersion":"10", "finalizers":[]}})),
            },
        ]);
        let mut context = shared_context(client).await;
        context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(
            std::sync::atomic::AtomicU8::new(5),
        ));
        cleanup(&context, &microvm).await.unwrap();
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_cancelled_candidate_cannot_claim_the_vacant_slot() {
        let microvm = agent();
        let (client, pending) = mock(vec![get(
            "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
            json!({"metadata":{"uid":"lease-uid", "resourceVersion":"21"}, "spec":{"leaseTransitions":2}}),
        )]);
        let error = ensure_slot(
            &client,
            "tengri",
            &microvm,
            &WorkloadIdentity::Fixture(8080),
            &crate::leadership::Guard::fixture().1,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("slot candidate was cancelled"));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_unenrolled_claimed_home_is_retained_for_recovery() {
        let microvm = agent();
        let (client, pending) = mock(vec![get(
            "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
            json!({"metadata":{"name":"slot-test", "uid":"lease-uid", "resourceVersion":"20"}, "spec":{
                "holderIdentity":serde_json::to_string(&allocation_for(&microvm).unwrap()).unwrap(), "leaseTransitions":2
            }}),
        )]);
        let mut context = shared_context(client).await;
        context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(
            std::sync::atomic::AtomicU8::new(5),
        ));
        let error = cleanup(&context, &microvm).await.unwrap_err();
        assert!(
            error
                .to_string()
                .contains("claimed retained home requires Ofz enrollment")
        );
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_cancellation_without_a_slot_releases_only_the_empty_candidate() {
        let mut microvm = agent();
        microvm.spec.slot = None;
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases",
                json!({"apiVersion":"coordination.k8s.io/v1", "kind":"LeaseList", "metadata":{}, "items":[]}),
            ),
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                serde_json::to_value(&microvm).unwrap(),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                code: 200,
                response: serde_json::to_value(&microvm).unwrap(),
                body: Some(json!({"metadata":{"resourceVersion":"10", "finalizers":[]}})),
            },
        ]);
        let mut context = shared_context(client).await;
        context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(
            std::sync::atomic::AtomicU8::new(5),
        ));
        cleanup(&context, &microvm).await.unwrap();
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_a_concurrent_claim_keeps_the_deleting_agents_finalizer() {
        let microvm = agent();
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                json!({"metadata":{"name":"slot-test", "uid":"lease-uid", "resourceVersion":"20"}, "spec":{"leaseTransitions":1}}),
            ),
            Exchange {
                method: Method::PUT,
                path: "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                code: 409,
                response: json!({"apiVersion":"v1", "kind":"Status", "status":"Failure", "reason":"Conflict", "message":"slot claimed concurrently", "code":409}),
                body: None,
            },
        ]);
        let error = cleanup(&shared_context(client).await, &microvm)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("slot claimed concurrently"));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_unclaimed_losers_finalize_without_touching_another_owners_assets()
    {
        let microvm = agent();
        for holder in [
            None,
            Some(Allocation {
                microvm_id: "winning-agent".into(),
                microvm_uid: "winning-owner".into(),
                epoch: 2,
            }),
            Some(Allocation {
                microvm_id: "next-agent".into(),
                microvm_uid: "next-owner".into(),
                epoch: 3,
            }),
        ] {
            let (client, pending) = mock(vec![
                get(
                    "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    json!({"metadata":{"name":"slot-test", "uid":"lease-uid", "resourceVersion":"21"}, "spec":{
                        "leaseTransitions": holder.as_ref().map_or(2, |claim| claim.epoch),
                        "holderIdentity": holder.map(|claim| serde_json::to_string(&claim).unwrap())
                    }}),
                ),
                get(
                    "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                    serde_json::to_value(&microvm).unwrap(),
                ),
                Exchange {
                    method: Method::PATCH,
                    path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                    code: 200,
                    response: serde_json::to_value(&microvm).unwrap(),
                    body: Some(json!({"metadata":{"resourceVersion":"10", "finalizers":[]}})),
                },
            ]);
            let mut context = shared_context(client).await;
            context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(
                Arc::new(std::sync::atomic::AtomicU8::new(5)),
            );
            cleanup(&context, &microvm).await.unwrap();
            assert!(pending.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_a_reassigned_active_slot_keeps_the_home_and_finalizer() {
        for status in [
            MicroVMStatus {
                pod_uid: Some("original-pod".into()),
                ..Default::default()
            },
            MicroVMStatus {
                pvc_name: Some("original-home".into()),
                ..Default::default()
            },
        ] {
            let mut microvm = agent();
            microvm.status = Some(status);
            let holder = Allocation {
                microvm_id: "another-agent".into(),
                microvm_uid: "another-owner".into(),
                epoch: 2,
            };
            let (client, pending) = mock(vec![get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                json!({"metadata":{"uid":"lease-uid", "resourceVersion":"21"}, "spec":{
                    "leaseTransitions":2, "holderIdentity":serde_json::to_string(&holder).unwrap()
                }}),
            )]);
            let error = cleanup(&shared_context(client).await, &microvm)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("active slot claim changed"));
            assert!(pending.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_lost_pod_without_a_stop_receipt_keeps_the_home_and_finalizer() {
        let microvm = agent();
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                json!({"metadata":{"uid":"lease-uid"}, "spec":{"holderIdentity":serde_json::to_string(&allocation_for(&microvm).unwrap()).unwrap()}}),
            ),
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                json!({"metadata":{"uid":"lease-uid"}, "spec":{"holderIdentity":serde_json::to_string(&allocation_for(&microvm).unwrap()).unwrap()}}),
            ),
            missing("/api/v1/namespaces/tengri/pods/slot-test"),
        ]);
        let error = cleanup(&shared_context(client).await, &microvm)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("not found"));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_cleanup_does_not_delete_a_replaced_home_after_the_pod_is_gone() {
        let mut microvm = agent();
        microvm
            .annotations_mut()
            .insert(STOPPED_POD_ANNOTATION.into(), "original-pod".into());
        let (client, pending) = mock(vec![
            missing("/api/v1/namespaces/tengri/pods/slot-test"),
            get(
                "/api/v1/namespaces/tengri/persistentvolumeclaims/original-home",
                json!({"metadata":{"uid":"replacement-pvc"}}),
            ),
        ]);
        let error = cleanup(&shared_context(client).await, &microvm)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("home replaced during deletion"));
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
    async fn runtime_shared_state_a_stop_receipt_makes_cleanup_retryable_after_all_assets_were_deleted()
     {
        let mut microvm = agent();
        microvm
            .annotations_mut()
            .insert(STOPPED_POD_ANNOTATION.into(), "original-pod".into());
        let (client, pending) = mock(vec![
            missing("/api/v1/namespaces/tengri/pods/slot-test"),
            missing("/api/v1/namespaces/tengri/persistentvolumeclaims/original-home"),
            missing("/api/v1/namespaces/tengri/secrets/slot-test-bootstrap"),
            missing("/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test"),
            missing("/api/v1/namespaces/tengri/persistentvolumeclaims/original-home"),
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                serde_json::to_value(&microvm).unwrap(),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                code: 200,
                response: serde_json::to_value(&microvm).unwrap(),
                body: Some(json!({"metadata":{"resourceVersion":"10", "finalizers":[]}})),
            },
        ]);
        cleanup(&shared_context(client).await, &microvm)
            .await
            .unwrap();
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn terminating_and_unreachable_vacancies_do_not_abort_the_pool_scan() {
        let lease = |name: &str| {
            json!({
                "metadata": {"name": name, "annotations": {
                    IMAGE_ANNOTATION: "guest-image",
                    POD_UID_ANNOTATION: format!("{name}-pod"),
                    HOME_UID_ANNOTATION: format!("{name}-home"),
                    HOME_NAME_ANNOTATION: format!("{name}-pvc")
                }}, "spec": {}
            })
        };
        let mut terminating = lease("terminating");
        // Skip terminating Pods before consulting their home or supervisor.
        terminating["metadata"]["annotations"]
            .as_object_mut()
            .unwrap()
            .remove(HOME_UID_ANNOTATION);
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases",
                json!({"metadata": {}, "items": [terminating, lease("unreachable"), lease("preparing")]}),
            ),
            get(
                "/api/v1/namespaces/tengri/pods/terminating",
                json!({"metadata":{
                    "uid":"terminating-pod", "deletionTimestamp":"2026-10-07T00:00:00Z"
                }, "status": {
                    "podIP":"127.0.0.1", "conditions":[{"type":"Ready", "status":"True"}]
                }}),
            ),
            get(
                "/api/v1/namespaces/tengri/pods/unreachable",
                json!({"metadata":{"uid":"unreachable-pod"}, "status": {
                    "podIP":"127.0.0.1", "conditions":[{"type":"Ready", "status":"True"}]
                }}),
            ),
            get(
                "/api/v1/namespaces/tengri/pods/preparing",
                json!({"metadata":{"uid":"preparing-pod"}, "status": {
                    "conditions":[{"type":"Ready", "status":"False"}]
                }}),
            ),
        ]);
        let result = prepared_slot(
            &client,
            "tengri",
            "guest-image",
            &WorkloadIdentity::Fixture(8080),
        )
        .await;
        assert!(
            result
                .unwrap_err()
                .downcast_ref::<NoPreparedSlot>()
                .is_some()
        );
        assert!(pending.lock().unwrap().is_empty());
    }

    #[test]
    fn transport_failure_does_not_claim_the_running_guest_failed() {
        let mut microvm = agent();
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Ready,
            guest_ready: true,
            runtime_epoch: microvm.spec.runtime_epoch.clone(),
            ..Default::default()
        });
        let status = failure_status(
            &microvm,
            &anyhow::Error::from(tonic::Status::cancelled("transport timeout")),
        );
        assert_eq!(status.phase, MicroVMPhase::Ready);
        assert!(!status.guest_ready);
        assert_eq!(status.conditions[0].status, "Unknown");
        assert_eq!(status.conditions[0].reason, "ReconcileUnavailable");
        assert!(status.failure_reason.is_none());
        let failed = failure_status(&microvm, &anyhow::anyhow!("retained-home binding changed"));
        assert_eq!(failed.phase, MicroVMPhase::Failed);
        assert!(!failed.guest_ready);
        assert_eq!(failed.conditions[0].status, "False");
    }

    #[tokio::test]
    async fn persisted_failure_transitions_increment_the_counter_once() {
        let metrics = metrics::Metrics::default();
        let failures = || {
            metrics
                .render()
                .lines()
                .find_map(|line| line.strip_prefix("tengri_guest_failures_total "))
                .unwrap()
                .parse::<u64>()
                .unwrap()
        };
        let before = failures();
        metrics::global().record_guest_failure();
        let microvm = agent();
        let mut failed = microvm.clone();
        failed.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Failed,
            message: Some("snapshot write failed".into()),
            ..Default::default()
        });
        let mut still_failed = failed.clone();
        still_failed.status.as_mut().unwrap().message = Some("snapshot retry failed".into());
        let patch = |response: &MicroVM| Exchange {
            method: Method::PATCH,
            path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
            code: 200,
            response: serde_json::to_value(response).unwrap(),
            body: None,
        };
        let (client, pending) = mock(vec![patch(&failed), patch(&still_failed)]);
        let updated = patch_status(
            &client,
            "tengri",
            &microvm,
            failed.status.as_ref().unwrap(),
            &metrics,
            &crate::leadership::Guard::fixture().1,
        )
        .await
        .unwrap();
        assert_eq!(failures(), before + 1);
        patch_status(
            &client,
            "tengri",
            &updated,
            still_failed.status.as_ref().unwrap(),
            &metrics,
            &crate::leadership::Guard::fixture().1,
        )
        .await
        .unwrap();
        assert_eq!(failures(), before + 1);
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn lost_leadership_prevents_status_mutation() {
        let microvm = agent();
        let (client, pending) = mock(vec![]);
        let (authority, leadership) = crate::leadership::Guard::fixture();
        authority.send_replace(None);
        let status = failure_status(&microvm, &anyhow::anyhow!("runtime unavailable"));
        assert!(
            patch_status(
                &client,
                "tengri",
                &microvm,
                &status,
                &metrics::Metrics::default(),
                &leadership
            )
            .await
            .is_err()
        );
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn unchanged_status_does_not_write_to_kubernetes() {
        let mut microvm = agent();
        let state = SlotState::Awake {
            claim: claim_for(&microvm).unwrap(),
        };
        let status = status_for(&microvm, &Pod::default(), &state, false);
        microvm.status = Some(status.clone());
        assert_eq!(status_for(&microvm, &Pod::default(), &state, false), status);
        let (client, pending) = mock(vec![]);
        assert_eq!(
            patch_status(
                &client,
                "tengri",
                &microvm,
                &status,
                &metrics::Metrics::default(),
                &crate::leadership::Guard::fixture().1,
            )
            .await
            .unwrap()
            .resource_version(),
            Some("10".into())
        );
        assert!(pending.lock().unwrap().is_empty());
    }

    #[test]
    fn runtime_recovery_records_the_condition_transition_once() {
        let mut microvm = agent();
        let state = SlotState::Awake {
            claim: claim_for(&microvm).unwrap(),
        };
        microvm.status = Some(status_for(&microvm, &Pod::default(), &state, false));
        let mut unknown = failure_status(
            &microvm,
            &anyhow::Error::from(tonic::Status::unavailable("dependency unavailable")),
        );
        unknown.conditions[0].last_transition_at = "2026-10-08T19:00:00Z".into();
        microvm.status = Some(unknown.clone());
        let repeated = failure_status(
            &microvm,
            &anyhow::Error::from(tonic::Status::aborted(
                "runtime authority changed before disclosure",
            )),
        );
        assert_eq!(repeated, unknown);
        let recovered = status_for(&microvm, &Pod::default(), &state, false);
        assert_eq!(recovered.conditions[0].status, "True");
        assert_eq!(recovered.conditions[0].reason, "GuestReady");
        assert_ne!(
            recovered.conditions[0].last_transition_at,
            unknown.conditions[0].last_transition_at
        );
        microvm.status = Some(recovered.clone());
        assert_eq!(
            status_for(&microvm, &Pod::default(), &state, false),
            recovered
        );
    }

    #[test]
    fn a_fenced_workspace_preserves_its_reconnect_path() {
        let mut microvm = agent();
        let state = SlotState::Failed {
            claim: Some(claim_for(&microvm).unwrap()),
            message: crate::slot::LIFECYCLE_WITHDRAWN.into(),
        };
        let pod = Pod::default();
        microvm.spec.desired_state = MicroVMDesiredState::Sleeping;
        let paused = status_for(&microvm, &pod, &state, true);
        assert_eq!(paused.phase, MicroVMPhase::Sleeping);
        assert_eq!(paused.conditions[0].reason, "AuthorizationPaused");
        assert!(!paused.guest_ready);
        assert!(paused.failure_reason.is_none());

        let sleeping = status_for(&microvm, &pod, &state, false);
        assert_eq!(sleeping.phase, MicroVMPhase::Sleeping);
        assert_eq!(sleeping.conditions[0].reason, "RetainedDisksStopped");

        microvm.spec.desired_state = MicroVMDesiredState::Running;
        for message in [
            crate::slot::LIFECYCLE_WITHDRAWN,
            crate::slot::GUEST_LIFECYCLE_TIMEOUT,
        ] {
            let stopped = SlotState::Failed {
                claim: Some(claim_for(&microvm).unwrap()),
                message: message.into(),
            };
            let booting = status_for(&microvm, &pod, &stopped, false);
            assert_eq!(booting.phase, MicroVMPhase::Booting);
            assert_eq!(booting.conditions[0].reason, "RetainedDiskBootInProgress");
            assert!(!booting.guest_ready);
        }
    }

    #[tokio::test]
    async fn unchanged_failure_does_not_trigger_another_reconciliation() {
        for error in [anyhow::anyhow!("slot unavailable"), NoPreparedSlot.into()] {
            let mut microvm = agent();
            let mut status = failure_status(&microvm, &error);
            status.conditions[0].last_transition_at = "2026-10-08T19:00:00Z".into();
            microvm.status = Some(status);
            let next = failure_status(&microvm, &error);
            let (client, pending) = mock(vec![]);
            patch_status(
                &client,
                "tengri",
                &microvm,
                &next,
                &metrics::Metrics::default(),
                &crate::leadership::Guard::fixture().1,
            )
            .await
            .unwrap();
            assert!(pending.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn preparing_and_failed_slots_cannot_claim_that_ram_was_released() {
        let microvm = agent();
        assert_eq!(
            status_for(&microvm, &Pod::default(), &SlotState::Preparing, false).conditions[0]
                .reason,
            "SnapshotLifecycleInProgress"
        );
        let failed = status_for(
            &microvm,
            &Pod::default(),
            &SlotState::Failed {
                claim: Some(claim_for(&microvm).unwrap()),
                message: "disk flush failed".into(),
            },
            false,
        );
        assert_eq!(failed.message.as_deref(), Some("disk flush failed"));
        assert_eq!(failed.conditions[0].message, "disk flush failed");
        assert!(!failed.guest_ready);
    }

    #[test]
    fn retirement_refuses_assets_adopted_by_any_microvm() {
        let microvm = agent();
        let metadata = pod::owned_metadata(Default::default(), &microvm);
        assert!(ensure_asset_owner(&metadata, None).is_err());
        assert!(ensure_asset_owner(&metadata, Some(&microvm)).is_ok());
        let mut other = microvm;
        other.metadata.uid = Some("different-owner".into());
        assert!(ensure_asset_owner(&metadata, Some(&other)).is_err());
    }

    async fn counting_supervisor() -> (
        u16,
        Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use axum::{Router, routing::any};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = calls.clone();
        let router = Router::new().fallback(any(move || {
            counter.fetch_add(1, Ordering::SeqCst);
            async { axum::http::StatusCode::SERVICE_UNAVAILABLE }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        (port, calls, task)
    }

    fn slot_pod_spec() -> serde_json::Value {
        json!({
            "initContainers": [{"name": "guest-artifacts", "image": "guest-image"}],
            "containers": [
                {"name": "supervisor", "image": "runtime-image"},
                {"name": "runner", "image": "runtime-image"}
            ]
        })
    }

    fn spare_lease_json(uid: &str, rv: &str) -> serde_json::Value {
        json!({
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": "slot-test",
                "uid": uid,
                "resourceVersion": rv,
                "annotations": {
                    POD_UID_ANNOTATION: "original-pod",
                    HOME_NAME_ANNOTATION: "original-home",
                    HOME_UID_ANNOTATION: "original-pvc",
                    IMAGE_ANNOTATION: "guest-image"
                }
            },
            "spec": {"leaseTransitions": 1}
        })
    }

    #[test]
    fn terminal_pod_classification_distinguishes_proven_termination_from_ambiguous_states() {
        let admission_rejected: Pod = serde_json::from_value(json!({
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "spec": slot_pod_spec(),
            "status": {
                "phase": "Failed",
                "reason": "UnexpectedAdmissionError",
                "message": "Allocate failed due to no healthy devices present",
                "conditions": [{"type": "PodScheduled", "status": "True"}]
            }
        }))
        .unwrap();
        assert!(matches!(
            classify_terminal_pod(&admission_rejected),
            Some(TerminalPodEvidence::NeverStarted { .. })
        ));

        let init_failed: Pod = serde_json::from_value(json!({
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "spec": slot_pod_spec(),
            "status": {
                "phase": "Failed",
                "podIP": "127.0.0.1",
                "initContainerStatuses": [{
                    "name": "guest-artifacts",
                    "image": "guest-image",
                    "imageID": "guest-image",
                    "ready": false,
                    "restartCount": 0,
                    "state": {"terminated": {"exitCode": 1, "reason": "Error"}}
                }],
                "containerStatuses": [
                    {"name": "supervisor", "image": "runtime-image", "imageID": "", "ready": false, "restartCount": 0, "state": {"waiting": {"reason": "PodInitializing"}}},
                    {"name": "runner", "image": "runtime-image", "imageID": "", "ready": false, "restartCount": 0, "state": {"waiting": {"reason": "PodInitializing"}}}
                ]
            }
        }))
        .unwrap();
        assert!(matches!(
            classify_terminal_pod(&init_failed),
            Some(TerminalPodEvidence::NeverStarted { .. })
        ));

        let all_terminated: Pod = serde_json::from_value(json!({
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "spec": slot_pod_spec(),
            "status": {
                "phase": "Failed",
                "reason": "UnexpectedAdmissionError",
                "podIP": "127.0.0.1",
                "initContainerStatuses": [{
                    "name": "guest-artifacts",
                    "image": "guest-image",
                    "imageID": "guest-image",
                    "ready": false,
                    "restartCount": 0,
                    "state": {"terminated": {"exitCode": 0, "reason": "Completed"}}
                }],
                "containerStatuses": [
                    {"name": "supervisor", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "started": false, "state": {"terminated": {"exitCode": 137, "reason": "Error"}}},
                    {"name": "runner", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "started": false, "state": {"terminated": {"exitCode": 137, "reason": "Error"}}}
                ]
            }
        }))
        .unwrap();
        assert!(matches!(
            classify_terminal_pod(&all_terminated),
            Some(TerminalPodEvidence::AllContainersTerminated { .. })
        ));

        for ambiguous in [
            // Bare Failed without container proof or kubelet rejection reason.
            json!({"metadata": {"name": "slot-test"}, "spec": slot_pod_spec(), "status": {"phase": "Failed"}}),
            // Previously had a podIP/sandbox without terminated container statuses.
            json!({"metadata": {"name": "slot-test"}, "spec": slot_pod_spec(), "status": {"phase": "Failed", "reason": "UnexpectedAdmissionError", "podIP": "127.0.0.1"}}),
            // ContainerStatusUnknown is not positive termination proof.
            json!({
                "metadata": {"name": "slot-test"},
                "spec": slot_pod_spec(),
                "status": {
                    "phase": "Failed",
                    "initContainerStatuses": [{"name": "guest-artifacts", "image": "guest-image", "imageID": "guest-image", "ready": false, "restartCount": 0, "state": {"terminated": {"exitCode": 0, "reason": "Completed"}}}],
                    "containerStatuses": [
                        {"name": "supervisor", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "state": {"terminated": {"exitCode": 137, "reason": "Error"}}},
                        {"name": "runner", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "state": {"terminated": {"exitCode": 137, "reason": "ContainerStatusUnknown"}}}
                    ]
                }
            }),
            // Runner still reports running despite Failed phase.
            json!({
                "metadata": {"name": "slot-test"},
                "spec": slot_pod_spec(),
                "status": {
                    "phase": "Failed",
                    "initContainerStatuses": [{"name": "guest-artifacts", "image": "guest-image", "imageID": "guest-image", "ready": false, "restartCount": 0, "state": {"terminated": {"exitCode": 0, "reason": "Completed"}}}],
                    "containerStatuses": [
                        {"name": "supervisor", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "state": {"terminated": {"exitCode": 137, "reason": "Error"}}},
                        {"name": "runner", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "started": true, "state": {"running": {}}}
                    ]
                }
            }),
        ] {
            let pod: Pod = serde_json::from_value(ambiguous).unwrap();
            assert!(matches!(
                classify_terminal_pod(&pod),
                Some(TerminalPodEvidence::Ambiguous { .. })
            ));
        }

        let unknown: Pod = serde_json::from_value(json!({
            "metadata": {"name": "slot-test"},
            "spec": slot_pod_spec(),
            "status": {"phase": "Unknown"}
        }))
        .unwrap();
        assert!(classify_terminal_pod(&unknown).is_none());
        assert!(pod_phase_is_unknown(&unknown));
    }

    #[tokio::test]
    async fn claimed_terminal_pod_publishes_slot_pod_terminal_without_contacting_supervisor() {
        use std::sync::atomic::Ordering;

        let (port, supervisor_calls, server) = counting_supervisor().await;
        let mut microvm = agent();
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Ready,
            pod_uid: Some("original-pod".into()),
            pvc_name: Some("original-home".into()),
            guest_ready: true,
            ..Default::default()
        });
        let allocation = allocation_for(&microvm).unwrap();
        let lease = json!({
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": "slot-test",
                "annotations": {
                    POD_UID_ANNOTATION: "original-pod",
                    HOME_UID_ANNOTATION: "original-pvc",
                    HOME_NAME_ANNOTATION: "original-home"
                }
            },
            "spec": {"holderIdentity": serde_json::to_string(&allocation).unwrap()}
        });
        let terminal_pod = json!({
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {
                "name": "slot-test",
                "uid": "original-pod",
                "resourceVersion": "15",
                "ownerReferences": [{
                    "apiVersion": "runtime.proompteng.ai/v1alpha1",
                    "kind": "MicroVM",
                    "name": allocation.microvm_id,
                    "uid": allocation.microvm_uid,
                    "controller": true
                }]
            },
            "spec": slot_pod_spec(),
            "status": {
                "phase": "Failed",
                "reason": "UnexpectedAdmissionError",
                "message": "Allocate failed due to no healthy devices present",
                "podIP": "127.0.0.1"
            }
        });
        let mut expected_updated = microvm.clone();
        let expected_status = terminal_pod_status(
            &microvm,
            &serde_json::from_value(terminal_pod.clone()).unwrap(),
            &classify_terminal_pod(&serde_json::from_value(terminal_pod.clone()).unwrap()).unwrap(),
        );
        expected_updated.status = Some(expected_status);

        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease.clone(),
            ),
            get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                terminal_pod.clone(),
            ),
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                json!(microvm),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
                code: 200,
                response: json!(expected_updated),
                body: None,
            },
            // maintain_slot on the claimed terminal Pod must skip in-place image upgrade.
            get("/api/v1/namespaces/tengri/pods/slot-test", terminal_pod),
        ]);
        let mut context = context(client);
        context.identity = WorkloadIdentity::Fixture(port);
        context.runtime_image = Arc::from("new-runtime-image");
        context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(
            std::sync::atomic::AtomicU8::new(6),
        ));

        let updated = converge(&context, &microvm, context.leader().unwrap())
            .await
            .unwrap();
        let status = updated.status.as_ref().unwrap();
        assert_eq!(status.phase, MicroVMPhase::Failed);
        assert!(!status.guest_ready);
        assert_eq!(status.failure_reason.as_deref(), Some("SlotPodTerminal"));
        assert_eq!(status.conditions[0].status, "False");
        assert_eq!(status.conditions[0].reason, "SlotPodTerminal");
        assert_eq!(updated.spec.slot, microvm.spec.slot);
        assert_eq!(updated.spec.runtime_epoch, microvm.spec.runtime_epoch);
        assert_eq!(updated.finalizers(), microvm.finalizers());

        // Claimed Pod in phase=Unknown returns transient Unavailable without calling supervisor.
        let unknown_pod = json!({
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": "slot-test", "uid": "original-pod", "resourceVersion": "16"},
            "spec": slot_pod_spec(),
            "status": {"phase": "Unknown", "podIP": "127.0.0.1"}
        });
        let (unknown_client, unknown_pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease.clone(),
            ),
            get("/api/v1/namespaces/tengri/pods/slot-test", unknown_pod),
        ]);
        let mut unknown_context = self::context(unknown_client);
        unknown_context.identity = WorkloadIdentity::Fixture(port);
        unknown_context.authorization = crate::authz::WorkspaceAuthorization::ControlledFixture(
            Arc::new(std::sync::atomic::AtomicU8::new(6)),
        );
        let unknown_err = converge(
            &unknown_context,
            &microvm,
            unknown_context.leader().unwrap(),
        )
        .await
        .unwrap_err();
        let unknown_status = failure_status(&microvm, &unknown_err);
        assert_eq!(unknown_status.conditions[0].status, "Unknown");
        assert_eq!(unknown_status.conditions[0].reason, "ReconcileUnavailable");
        assert!(unknown_pending.lock().unwrap().is_empty());

        let claimed_lease: Lease = serde_json::from_value(lease).unwrap();
        assert_eq!(
            maintain_slot(&context, &claimed_lease).await.unwrap(),
            SlotMaintenance::Active
        );
        assert_eq!(supervisor_calls.load(Ordering::SeqCst), 0);
        assert!(pending.lock().unwrap().is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn unclaimed_terminal_spare_retires_across_reconciles_without_supervisor_and_handles_csi_ebusy()
     {
        use std::sync::atomic::Ordering;

        let (port, supervisor_calls, server) = counting_supervisor().await;
        for pod_status in [
            json!({
                "phase": "Failed",
                "reason": "UnexpectedAdmissionError",
                "message": "Allocate failed due to no healthy devices present",
                "conditions": [{"type": "PodScheduled", "status": "True"}]
            }),
            json!({
                "phase": "Failed",
                "reason": "UnexpectedAdmissionError",
                "podIP": "127.0.0.1",
                "initContainerStatuses": [{
                    "name": "guest-artifacts",
                    "image": "guest-image",
                    "imageID": "guest-image",
                    "ready": false,
                    "restartCount": 0,
                    "state": {"terminated": {"exitCode": 0, "reason": "Completed"}}
                }],
                "containerStatuses": [
                    {"name": "supervisor", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "started": false, "state": {"terminated": {"exitCode": 137, "reason": "Error"}}},
                    {"name": "runner", "image": "runtime-image", "imageID": "runtime-image", "ready": false, "restartCount": 0, "started": false, "state": {"terminated": {"exitCode": 137, "reason": "Error"}}}
                ]
            }),
        ] {
            let lease_uid = "22222222-2222-4222-8222-222222222222";
            let lease: Lease = serde_json::from_value(spare_lease_json(lease_uid, "20")).unwrap();
            let retirement_claim = Allocation {
                microvm_id: "slot-test".into(),
                microvm_uid: lease_uid.into(),
                epoch: 2,
            };
            let mut reserved = spare_lease_json(lease_uid, "21");
            reserved["spec"]["holderIdentity"] =
                json!(serde_json::to_string(&retirement_claim).unwrap());
            reserved["spec"]["leaseTransitions"] = json!(2);
            reserved["metadata"]["annotations"][RETIRING_ANNOTATION] = json!(lease_uid);
            let mut recorded = reserved.clone();
            recorded["metadata"]["resourceVersion"] = json!("22");
            recorded["metadata"]["annotations"][TERMINAL_POD_ANNOTATION] = json!("original-pod");

            let pod = json!({
                "apiVersion": "v1",
                "kind": "Pod",
                "metadata": {"name": "slot-test", "uid": "original-pod", "resourceVersion": "30"},
                "spec": slot_pod_spec(),
                "status": pod_status
            });
            let mut terminating_pod = pod.clone();
            terminating_pod["metadata"]["deletionTimestamp"] = json!("2026-11-29T00:00:00Z");

            let home = json!({
                "apiVersion": "v1",
                "kind": "PersistentVolumeClaim",
                "metadata": {"name": "original-home", "uid": "original-pvc", "resourceVersion": "40"}
            });
            let secret = json!({
                "apiVersion": "v1",
                "kind": "Secret",
                "metadata": {"name": "slot-test-bootstrap", "uid": "secret-uid", "resourceVersion": "50"}
            });

            let (client, pending) = mock(vec![
                // Pass 1: discover terminal spare, CAS Lease retirement, record TERMINAL_POD_ANNOTATION, issue Pod DELETE, return Active (non-blocking).
                get("/api/v1/namespaces/tengri/pods/slot-test", pod.clone()),
                Exchange {
                    method: Method::PUT,
                    path: "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    code: 200,
                    response: reserved.clone(),
                    body: None,
                },
                get("/api/v1/namespaces/tengri/pods/slot-test", pod.clone()),
                Exchange {
                    method: Method::PATCH,
                    path: "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    code: 200,
                    response: recorded.clone(),
                    body: Some(json!({
                        "metadata": {
                            "resourceVersion": "21",
                            "annotations": {TERMINAL_POD_ANNOTATION: "original-pod"}
                        }
                    })),
                },
                get("/api/v1/namespaces/tengri/pods/slot-test", pod.clone()),
                Exchange {
                    method: Method::DELETE,
                    path: "/api/v1/namespaces/tengri/pods/slot-test",
                    code: 200,
                    response: terminating_pod.clone(),
                    body: Some(
                        json!({"preconditions": {"resourceVersion": "30", "uid": "original-pod"}}),
                    ),
                },
                // Pass 2 (CSI EBUSY): Pod still has deletionTimestamp; must NOT re-delete Pod or touch PVC/Secret/Lease.
                get("/api/v1/namespaces/tengri/pods/slot-test", terminating_pod),
                // Pass 3 (replay after Pod disappears): delete PVC with preconditions and wait until PVC is gone.
                missing("/api/v1/namespaces/tengri/pods/slot-test"),
                get(
                    "/api/v1/namespaces/tengri/persistentvolumeclaims/original-home",
                    home.clone(),
                ),
                Exchange {
                    method: Method::DELETE,
                    path: "/api/v1/namespaces/tengri/persistentvolumeclaims/original-home",
                    code: 200,
                    response: home,
                    body: Some(
                        json!({"preconditions": {"resourceVersion": "40", "uid": "original-pvc"}}),
                    ),
                },
                // Pass 4 (replay after PVC disappears): delete Secret and Lease with preconditions, return Retired.
                missing("/api/v1/namespaces/tengri/pods/slot-test"),
                missing("/api/v1/namespaces/tengri/persistentvolumeclaims/original-home"),
                get(
                    "/api/v1/namespaces/tengri/secrets/slot-test-bootstrap",
                    secret.clone(),
                ),
                Exchange {
                    method: Method::DELETE,
                    path: "/api/v1/namespaces/tengri/secrets/slot-test-bootstrap",
                    code: 200,
                    response: secret,
                    body: Some(
                        json!({"preconditions": {"resourceVersion": "50", "uid": "secret-uid"}}),
                    ),
                },
                get(
                    "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    recorded.clone(),
                ),
                Exchange {
                    method: Method::DELETE,
                    path: "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                    code: 200,
                    response: recorded.clone(),
                    body: Some(
                        json!({"preconditions": {"resourceVersion": "22", "uid": lease_uid}}),
                    ),
                },
            ]);
            let mut context = context(client);
            context.identity = WorkloadIdentity::Fixture(port);

            assert_eq!(
                maintain_slot(&context, &lease).await.unwrap(),
                SlotMaintenance::Active
            );
            let recorded_lease: Lease = serde_json::from_value(recorded).unwrap();
            assert!(
                !recorded_lease
                    .annotations()
                    .contains_key(STOPPED_POD_ANNOTATION)
            );
            assert_eq!(
                recorded_lease
                    .annotations()
                    .get(TERMINAL_POD_ANNOTATION)
                    .map(String::as_str),
                Some("original-pod")
            );
            assert_eq!(
                maintain_slot(&context, &recorded_lease).await.unwrap(),
                SlotMaintenance::Active
            );
            assert_eq!(
                maintain_slot(&context, &recorded_lease).await.unwrap(),
                SlotMaintenance::Active
            );
            assert_eq!(
                maintain_slot(&context, &recorded_lease).await.unwrap(),
                SlotMaintenance::Retired
            );
            assert!(pending.lock().unwrap().is_empty());
        }
        assert_eq!(supervisor_calls.load(Ordering::SeqCst), 0);
        server.abort();
    }

    #[tokio::test]
    async fn ambiguous_unknown_missing_replaced_and_conflicting_terminal_spares_keep_home_protected()
     {
        use std::sync::atomic::Ordering;

        let (port, supervisor_calls, server) = counting_supervisor().await;
        let lease_uid = "22222222-2222-4222-8222-222222222222";
        let lease: Lease = serde_json::from_value(spare_lease_json(lease_uid, "20")).unwrap();

        // 1. Unknown phase, 404 missing Pod, ambiguous Failed Pod, replaced UID: all fail closed with zero supervisor calls.
        for exchange in [
            get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({"metadata": {"name": "slot-test", "uid": "original-pod"}, "spec": slot_pod_spec(), "status": {"phase": "Unknown", "podIP": "127.0.0.1"}}),
            ),
            missing("/api/v1/namespaces/tengri/pods/slot-test"),
            get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({"metadata": {"name": "slot-test", "uid": "original-pod"}, "spec": slot_pod_spec(), "status": {"phase": "Failed", "reason": "UnexpectedAdmissionError", "podIP": "127.0.0.1"}}),
            ),
            get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({"metadata": {"name": "slot-test", "uid": "replaced-pod"}, "spec": slot_pod_spec(), "status": {"phase": "Failed", "reason": "UnexpectedAdmissionError"}}),
            ),
        ] {
            let (client, pending) = mock(vec![exchange]);
            let mut context = context(client);
            context.identity = WorkloadIdentity::Fixture(port);
            assert!(maintain_slot(&context, &lease).await.is_err());
            assert!(pending.lock().unwrap().is_empty());
        }

        // 2. Concurrent claim CAS (409 on Lease replace) stops before any Pod or PVC deletion.
        let (client, pending) = mock(vec![
            get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({
                    "metadata": {"name": "slot-test", "uid": "original-pod", "resourceVersion": "30"},
                    "spec": slot_pod_spec(),
                    "status": {"phase": "Failed", "reason": "UnexpectedAdmissionError"}
                }),
            ),
            Exchange {
                method: Method::PUT,
                path: "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                code: 409,
                response: json!({"apiVersion": "v1", "kind": "Status", "status": "Failure", "reason": "Conflict", "message": "claimed concurrently", "code": 409}),
                body: None,
            },
        ]);
        let mut context = context(client);
        context.identity = WorkloadIdentity::Fixture(port);
        assert!(maintain_slot(&context, &lease).await.is_err());
        assert!(pending.lock().unwrap().is_empty());

        // 3. Candidate selection skips terminal and Unknown Pods before constructing SlotClient.
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases",
                json!({"metadata": {}, "items": [spare_lease_json(lease_uid, "20")]}),
            ),
            get(
                "/api/v1/namespaces/tengri/pods/slot-test",
                json!({
                    "metadata": {"name": "slot-test", "uid": "original-pod"},
                    "spec": slot_pod_spec(),
                    "status": {
                        "phase": "Failed",
                        "reason": "UnexpectedAdmissionError",
                        "podIP": "127.0.0.1",
                        "conditions": [{"type": "Ready", "status": "True"}]
                    }
                }),
            ),
        ]);
        let candidate = prepared_slot(
            &client,
            "tengri",
            "guest-image",
            &WorkloadIdentity::Fixture(port),
        )
        .await;
        assert!(
            candidate
                .unwrap_err()
                .downcast_ref::<NoPreparedSlot>()
                .is_some()
        );
        assert!(pending.lock().unwrap().is_empty());

        assert_eq!(supervisor_calls.load(Ordering::SeqCst), 0);
        server.abort();
    }

    #[tokio::test]
    async fn intent_patch_completes_restore_in_one_reconcile_with_single_fence_and_lease_read() {
        use crate::slot::runner::SlotStatus;
        use axum::{
            Json, Router,
            routing::{get as route_get, post},
        };
        use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

        let mut microvm = agent();
        microvm.spec.desired_state = MicroVMDesiredState::Sleeping;
        microvm.metadata.generation = Some(2);
        microvm.annotations_mut().insert(
            crate::activity::ACTIVE_RUN_ANNOTATION.into(),
            "idle-sleep/stale".into(),
        );
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Sleeping,
            pod_uid: Some("original-pod".into()),
            pvc_name: Some("original-home".into()),
            ..Default::default()
        });

        // Mode 8 returns a new runtime_epoch ("22222222-...") with running=true, runtime_allowed=true,
        // proving sleep racing resume clears the stale idle-sleep claim and restores in one reconcile.
        let mut updated = microvm.clone();
        updated.spec.desired_state = MicroVMDesiredState::Running;
        updated.spec.runtime_epoch = "22222222-2222-4222-8222-222222222222".into();
        updated.metadata.generation = Some(3);
        updated.metadata.resource_version = Some("11".into());
        updated
            .annotations_mut()
            .remove(crate::activity::ACTIVE_RUN_ANNOTATION);

        let previous_claim = claim_for(&microvm).unwrap();
        let next_claim = claim_for(&updated).unwrap();
        let sleeping_status = SlotStatus {
            identity: crate::slot::SlotIdentity {
                pod_uid: "original-pod".into(),
                pvc_uid: "original-pvc".into(),
                image: "guest-image".into(),
                kernel_sha256: "fixture-kernel".into(),
                firecracker_version: crate::slot::FIRECRACKER_VERSION.into(),
                cpu: "fixture-cpu".into(),
            },
            state: SlotState::Sleeping {
                claim: previous_claim,
                snapshot: crate::slot::Snapshot { generation: 1 },
            },
        };
        let mut awake_status = sleeping_status.clone();
        awake_status.state = SlotState::Awake {
            claim: next_claim.clone(),
        };

        let fence_calls = Arc::new(AtomicUsize::new(0));
        let restore_calls = Arc::new(AtomicUsize::new(0));
        let fences = fence_calls.clone();
        let restores = restore_calls.clone();
        let router = Router::new()
            .route(
                "/slot/fence",
                post(move || {
                    fences.fetch_add(1, Ordering::SeqCst);
                    async { axum::http::StatusCode::NO_CONTENT }
                }),
            )
            .route(
                "/slot/status",
                route_get(move || {
                    let status = sleeping_status.clone();
                    async move { Json(status) }
                }),
            )
            .route(
                "/slot/restore",
                post(move |Json(claim): Json<Claim>| {
                    assert_eq!(claim, next_claim);
                    restores.fetch_add(1, Ordering::SeqCst);
                    let status = awake_status.clone();
                    async move { Json(status) }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let lease = json!({
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": "slot-test",
                "annotations": {
                    POD_UID_ANNOTATION: "original-pod",
                    HOME_UID_ANNOTATION: "original-pvc",
                    HOME_NAME_ANNOTATION: "original-home"
                }
            },
            "spec": {"holderIdentity": serde_json::to_string(&allocation_for(&microvm).unwrap()).unwrap()}
        });
        let pod = json!({
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "status": {"podIP": "127.0.0.1"}
        });
        let mut ready_response = updated.clone();
        ready_response.status = Some(status_for(
            &updated,
            &serde_json::from_value(pod.clone()).unwrap(),
            &SlotState::Awake {
                claim: claim_for(&updated).unwrap(),
            },
            false,
        ));

        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease,
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                code: 200,
                response: json!(updated),
                body: None,
            },
            get("/api/v1/namespaces/tengri/pods/slot-test", pod),
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                json!(updated),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
                code: 200,
                response: json!(ready_response),
                body: None,
            },
        ]);
        let mut context = context(client);
        context.identity = WorkloadIdentity::Fixture(port);
        context.authorization =
            crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(AtomicU8::new(8)));

        let result = converge(&context, &microvm, context.leader().unwrap())
            .await
            .unwrap();
        server.abort();
        assert_eq!(result.status.as_ref().unwrap().phase, MicroVMPhase::Ready);
        assert!(result.status.as_ref().unwrap().guest_ready);
        assert_eq!(fence_calls.load(Ordering::SeqCst), 1);
        assert_eq!(restore_calls.load(Ordering::SeqCst), 1);
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn intent_patch_rejects_cas_conflict_regressed_generation_and_reinstalls_fence_after_supervisor_restart()
     {
        use crate::slot::runner::SlotStatus;
        use axum::{
            Json, Router,
            routing::{get as route_get, post},
        };
        use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

        let (dead_port, dead_calls, dead_server) = counting_supervisor().await;
        let mut microvm = agent();
        microvm.spec.desired_state = MicroVMDesiredState::Sleeping;
        microvm.metadata.generation = Some(4);
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Sleeping,
            pod_uid: Some("original-pod".into()),
            pvc_name: Some("original-home".into()),
            ..Default::default()
        });
        let lease = json!({
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": "slot-test",
                "annotations": {
                    POD_UID_ANNOTATION: "original-pod",
                    HOME_UID_ANNOTATION: "original-pvc",
                    HOME_NAME_ANNOTATION: "original-home"
                }
            },
            "spec": {"holderIdentity": serde_json::to_string(&allocation_for(&microvm).unwrap()).unwrap()}
        });

        // 1. CAS 409 on intent PATCH stops before contacting supervisor.
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease.clone(),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                code: 409,
                response: json!({"apiVersion": "v1", "kind": "Status", "status": "Failure", "reason": "Conflict", "message": "conflict", "code": 409}),
                body: None,
            },
        ]);
        let mut ctx = context(client);
        ctx.identity = WorkloadIdentity::Fixture(dead_port);
        ctx.authorization =
            crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(AtomicU8::new(6)));
        assert!(
            converge(&ctx, &microvm, ctx.leader().unwrap())
                .await
                .is_err()
        );
        assert!(pending.lock().unwrap().is_empty());

        // 2. Regressed generation in PATCH response fails closed without calling supervisor.
        let mut regressed = microvm.clone();
        regressed.spec.desired_state = MicroVMDesiredState::Running;
        regressed.metadata.generation = Some(3);
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease.clone(),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                code: 200,
                response: json!(regressed),
                body: None,
            },
        ]);
        let mut ctx = context(client);
        ctx.identity = WorkloadIdentity::Fixture(dead_port);
        ctx.authorization =
            crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(AtomicU8::new(6)));
        assert!(
            converge(&ctx, &microvm, ctx.leader().unwrap())
                .await
                .is_err()
        );
        assert!(pending.lock().unwrap().is_empty());
        assert_eq!(dead_calls.load(Ordering::SeqCst), 0);
        dead_server.abort();

        // 3. Supervisor restart while guest stays Awake reinstalls the leader fence at the readiness boundary.
        let mut awake_vm = agent();
        awake_vm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Ready,
            pod_uid: Some("original-pod".into()),
            pvc_name: Some("original-home".into()),
            guest_ready: true,
            ..Default::default()
        });
        let claim = claim_for(&awake_vm).unwrap();
        let awake_status = SlotStatus {
            identity: crate::slot::SlotIdentity {
                pod_uid: "original-pod".into(),
                pvc_uid: "original-pvc".into(),
                image: "guest-image".into(),
                kernel_sha256: "fixture-kernel".into(),
                firecracker_version: crate::slot::FIRECRACKER_VERSION.into(),
                cpu: "fixture-cpu".into(),
            },
            state: SlotState::Awake { claim },
        };
        let fence_calls = Arc::new(AtomicUsize::new(0));
        let fences = fence_calls.clone();
        let router = Router::new()
            .route(
                "/slot/fence",
                post(move || {
                    fences.fetch_add(1, Ordering::SeqCst);
                    async { axum::http::StatusCode::NO_CONTENT }
                }),
            )
            .route(
                "/slot/status",
                route_get(move || {
                    let status = awake_status.clone();
                    async move { Json(status) }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let pod = json!({
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "status": {"podIP": "127.0.0.1"}
        });
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease,
            ),
            get("/api/v1/namespaces/tengri/pods/slot-test", pod),
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                json!(awake_vm),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
                code: 200,
                response: json!(awake_vm),
                body: None,
            },
        ]);
        let mut ctx = context(client);
        ctx.identity = WorkloadIdentity::Fixture(port);
        ctx.authorization =
            crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(AtomicU8::new(6)));
        converge(&ctx, &awake_vm, ctx.leader().unwrap())
            .await
            .unwrap();
        server.abort();
        assert_eq!(fence_calls.load(Ordering::SeqCst), 1);
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn leader_loss_during_restore_blocks_restore_dispatch() {
        use crate::slot::runner::SlotStatus;
        use axum::{
            Json, Router,
            routing::{get as route_get, post},
        };
        use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};

        let mut microvm = agent();
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Sleeping,
            pod_uid: Some("original-pod".into()),
            pvc_name: Some("original-home".into()),
            ..Default::default()
        });
        let claim = claim_for(&microvm).unwrap();
        let sleeping_status = SlotStatus {
            identity: crate::slot::SlotIdentity {
                pod_uid: "original-pod".into(),
                pvc_uid: "original-pvc".into(),
                image: "guest-image".into(),
                kernel_sha256: "fixture-kernel".into(),
                firecracker_version: crate::slot::FIRECRACKER_VERSION.into(),
                cpu: "fixture-cpu".into(),
            },
            state: SlotState::Sleeping {
                claim: claim.clone(),
                snapshot: crate::slot::Snapshot { generation: 1 },
            },
        };
        let (authority, leadership) = crate::leadership::Guard::fixture();
        let restore_calls = Arc::new(AtomicUsize::new(0));
        let restores = restore_calls.clone();
        let router = Router::new()
            .route(
                "/slot/fence",
                post(move || {
                    authority.send_replace(None);
                    async { axum::http::StatusCode::NO_CONTENT }
                }),
            )
            .route(
                "/slot/status",
                route_get(move || {
                    let status = sleeping_status.clone();
                    async move { Json(status) }
                }),
            )
            .route(
                "/slot/restore",
                post(move || {
                    restores.fetch_add(1, Ordering::SeqCst);
                    async { axum::http::StatusCode::OK }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let lease = json!({
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": "slot-test",
                "annotations": {
                    POD_UID_ANNOTATION: "original-pod",
                    HOME_UID_ANNOTATION: "original-pvc",
                    HOME_NAME_ANNOTATION: "original-home"
                }
            },
            "spec": {"holderIdentity": serde_json::to_string(&claim.allocation()).unwrap()}
        });
        let pod = json!({
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "status": {"podIP": "127.0.0.1"}
        });
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease,
            ),
            get("/api/v1/namespaces/tengri/pods/slot-test", pod),
        ]);
        let mut ctx = context(client);
        ctx.identity = WorkloadIdentity::Fixture(port);
        ctx.authorization =
            crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(AtomicU8::new(6)));
        ctx.leadership = Some(leadership);

        let err = converge(&ctx, &microvm, ctx.leadership.as_ref().unwrap())
            .await
            .unwrap_err();
        server.abort();
        assert!(err.to_string().contains("leader"));
        assert_eq!(restore_calls.load(Ordering::SeqCst), 0);
        assert!(pending.lock().unwrap().is_empty());
    }

    #[test]
    fn status_for_refreshes_ready_at_on_new_activation_and_preserves_across_probes() {
        let mut microvm = agent();
        let stale_ready = "2020-01-01T00:00:00Z".to_owned();
        let pod: Pod = serde_json::from_value(json!({
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "status": {"podIP": "127.0.0.1"}
        }))
        .unwrap();
        let awake = SlotState::Awake {
            claim: claim_for(&microvm).unwrap(),
        };

        // 1. Stale ready_at from a prior runtime epoch must be replaced on activation.
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Ready,
            guest_ready: true,
            runtime_epoch: "11111111-1111-4111-8111-111111111111".into(),
            pod_uid: Some("original-pod".into()),
            ready_at: Some(stale_ready.clone()),
            ..MicroVMStatus::default()
        });
        let activated = status_for(&microvm, &pod, &awake, false);
        assert_eq!(activated.phase, MicroVMPhase::Ready);
        assert_ne!(activated.ready_at.as_deref(), Some(stale_ready.as_str()));

        // 2. Repeated probes of the same Ready activation preserve ready_at.
        microvm.status = Some(activated.clone());
        let probed = status_for(&microvm, &pod, &awake, false);
        assert_eq!(probed.ready_at, activated.ready_at);

        // 3. Same-epoch cold recovery after Booting/Failed stamps a fresh ready_at.
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Booting,
            guest_ready: false,
            runtime_epoch: microvm.spec.runtime_epoch.clone(),
            pod_uid: Some("original-pod".into()),
            ready_at: Some(stale_ready.clone()),
            ..MicroVMStatus::default()
        });
        let recovered = status_for(&microvm, &pod, &awake, false);
        assert_ne!(recovered.ready_at.as_deref(), Some(stale_ready.as_str()));
    }

    #[tokio::test]
    async fn converge_publishes_ready_before_evaluating_automatic_sleep_on_slow_restore() {
        use crate::slot::runner::SlotStatus;
        use axum::{
            Json, Router,
            routing::{get as route_get, post},
        };
        use std::sync::atomic::AtomicU8;

        let mut microvm = agent();
        microvm.spec.power.idle_timeout_minutes = 1;
        // Restore took longer than the 1-minute timeout, so spec.idle_deadline is already past
        // while status has not yet published Ready for this activation.
        microvm.spec.idle_deadline = (Utc::now() - chrono::Duration::minutes(5)).to_rfc3339();
        microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Booting,
            guest_ready: false,
            runtime_epoch: microvm.spec.runtime_epoch.clone(),
            pod_uid: Some("original-pod".into()),
            ..MicroVMStatus::default()
        });
        let claim = claim_for(&microvm).unwrap();
        let awake_status = SlotStatus {
            identity: crate::slot::SlotIdentity {
                pod_uid: "original-pod".into(),
                pvc_uid: "original-pvc".into(),
                image: "guest-image".into(),
                kernel_sha256: "fixture-kernel".into(),
                firecracker_version: crate::slot::FIRECRACKER_VERSION.into(),
                cpu: "fixture-cpu".into(),
            },
            state: SlotState::Awake {
                claim: claim.clone(),
            },
        };
        let router = Router::new()
            .route(
                "/slot/status",
                route_get(move || {
                    let status = awake_status.clone();
                    async move { Json(status) }
                }),
            )
            .route(
                "/slot/fence",
                post(|| async { axum::http::StatusCode::NO_CONTENT }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let lease = json!({
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": "slot-test",
                "annotations": {
                    POD_UID_ANNOTATION: "original-pod",
                    HOME_UID_ANNOTATION: "original-pvc",
                    HOME_NAME_ANNOTATION: "original-home"
                }
            },
            "spec": {"holderIdentity": serde_json::to_string(&claim.allocation()).unwrap()}
        });
        let pod = json!({
            "apiVersion": "v1",
            "kind": "Pod",
            "metadata": {"name": "slot-test", "uid": "original-pod"},
            "status": {"podIP": "127.0.0.1"}
        });
        let mut ready_microvm = microvm.clone();
        ready_microvm.status = Some(MicroVMStatus {
            phase: MicroVMPhase::Ready,
            guest_ready: true,
            runtime_epoch: microvm.spec.runtime_epoch.clone(),
            pod_uid: Some("original-pod".into()),
            ready_at: Some(Utc::now().to_rfc3339()),
            ..MicroVMStatus::default()
        });
        let (client, pending) = mock(vec![
            get(
                "/apis/coordination.k8s.io/v1/namespaces/tengri/leases/slot-test",
                lease,
            ),
            get("/api/v1/namespaces/tengri/pods/slot-test", pod),
            get(
                "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test",
                json!(microvm),
            ),
            Exchange {
                method: Method::PATCH,
                path: "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent-test/status",
                code: 200,
                response: json!(ready_microvm),
                body: None,
            },
        ]);
        let mut ctx = context(client);
        ctx.identity = WorkloadIdentity::Fixture(port);
        ctx.authorization =
            crate::authz::WorkspaceAuthorization::ControlledFixture(Arc::new(AtomicU8::new(6)));

        let updated = converge(&ctx, &microvm, ctx.leader().unwrap())
            .await
            .unwrap();
        server.abort();
        assert_eq!(
            updated.status.as_ref().map(|s| s.phase),
            Some(MicroVMPhase::Ready)
        );
        assert!(!crate::activity::idle_deadline_passed(&updated, Utc::now()));
        assert!(pending.lock().unwrap().is_empty());
    }
}
