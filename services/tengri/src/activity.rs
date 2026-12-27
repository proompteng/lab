use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};

use anyhow::Context;
use chrono::{DateTime, Utc};
use kube::{
    Api, Client, ResourceExt,
    api::{Patch, PatchParams},
};
use serde_json::json;

use crate::{
    crd::MicroVM,
    guest::{GuestPool, authorization::GuestAuthority},
};

#[derive(Clone)]
pub struct AgentWorkMonitor {
    guests: GuestPool,
    authority: GuestAuthority,
    activity: ActivityTracker,
}

impl AgentWorkMonitor {
    pub fn new(guests: GuestPool, authority: GuestAuthority, activity: ActivityTracker) -> Self {
        Self {
            guests,
            authority,
            activity,
        }
    }

    // Read directly from the guest; an absent subscriber, lost replay window or
    // controller restart must never turn ongoing work into an idle workspace.
    pub async fn permits_sleep(&self, microvm: &MicroVM) -> anyhow::Result<bool> {
        let guest = self
            .guests
            .for_microvm(microvm, self.authority.probe())
            .await?;
        let work = guest.codex_activity().await?;
        let now = Utc::now();
        let idle_ms = work.idle_for_ms.min(i64::MAX as u64) as i64;
        if work.working || idle_ms < i64::from(microvm.spec.power.idle_timeout_minutes) * 60_000 {
            let changed_at = if work.working {
                now
            } else {
                now.checked_sub_signed(chrono::Duration::milliseconds(idle_ms))
                    .ok_or_else(|| anyhow::anyhow!("invalid agent idle interval"))?
            };
            self.activity.touch_agent_work(microvm, changed_at).await?;
            return Ok(false);
        }
        Ok(true)
    }
}

const STREAM_ACTIVITY_INTERVAL: Duration = Duration::from_secs(10);
const CONTROL_ADMISSION_RETRY_BUDGET: Duration = Duration::from_secs(1);
pub const LAST_AGENT_WORK_ANNOTATION: &str = "runtime.proompteng.ai/last-agent-work-at";
pub const LAST_ACTIVITY_ANNOTATION: &str = "runtime.proompteng.ai/last-activity-at";
pub(crate) const CONTROL_ADMISSION_ANNOTATION: &str = "runtime.proompteng.ai/control-admitted-at";
pub const RESUME_STARTED_AT_ANNOTATION: &str = "runtime.proompteng.ai/resume-started-at";
pub const ACTIVE_RUN_ANNOTATION: &str = "runtime.proompteng.ai/active-run";
const IDLE_SLEEP_PREFIX: &str = "idle-sleep/";

pub fn has_idle_sleep_claim(microvm: &MicroVM) -> bool {
    microvm
        .metadata
        .annotations
        .as_ref()
        .and_then(|a| a.get(ACTIVE_RUN_ANNOTATION))
        .is_some_and(|claim| claim == &format!("{IDLE_SLEEP_PREFIX}{}", microvm.spec.runtime_epoch))
}

pub fn is_idle_sleep_claim(value: &str) -> bool {
    value.starts_with(IDLE_SLEEP_PREFIX)
}

pub fn has_active_run_pin(microvm: &MicroVM) -> bool {
    microvm
        .metadata
        .annotations
        .as_ref()
        .and_then(|a| a.get(ACTIVE_RUN_ANNOTATION))
        .is_some_and(|value| !is_idle_sleep_claim(value))
}

pub fn current_ready_at(microvm: &MicroVM) -> Option<&str> {
    let status = microvm.status.as_ref()?;
    if status.phase != crate::crd::MicroVMPhase::Ready
        || !status.guest_ready
        || status.runtime_epoch != microvm.spec.runtime_epoch
    {
        return None;
    }
    if let Some(slot) = microvm.spec.slot.as_ref()
        && status.pod_uid.as_deref() != Some(slot.pod_uid.as_str())
    {
        return None;
    }
    status.ready_at.as_deref()
}

pub async fn claim_idle_sleep(
    client: Client,
    namespace: &str,
    microvm: &MicroVM,
) -> anyhow::Result<MicroVM> {
    use kube::ResourceExt;
    let api: Api<MicroVM> = Api::namespaced(client, namespace);
    let uid = microvm
        .uid()
        .context("MicroVM UID required for idle sleep")?;
    let version = microvm
        .resource_version()
        .context("MicroVM resource version required for idle sleep")?;
    Ok(api.patch(&microvm.name_any(),&PatchParams::default(),&Patch::Merge(json!({"metadata":{"uid":uid,"resourceVersion":version,"annotations":{ACTIVE_RUN_ANNOTATION:format!("{IDLE_SLEEP_PREFIX}{}",microvm.spec.runtime_epoch)}}}))).await?)
}

#[derive(Clone, Copy)]
pub(crate) enum ControlActivity {
    Interaction,
    Observation,
}

#[derive(Clone)]
pub struct ActivityTracker {
    client: Client,
    namespace: Arc<str>,
    admissions: Arc<Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>>,
}

impl ActivityTracker {
    pub fn new(client: Client, namespace: String) -> Self {
        Self {
            client,
            namespace: namespace.into(),
            admissions: Default::default(),
        }
    }

    // Control admission and idle sleep contend on the same resource version.
    // Admit against the sleep fence before issuing authority, including on cached clients.
    // Background observers contend on that fence without resetting the idle clock.
    pub(crate) async fn admit_control(
        &self,
        claim: &crate::slot::Claim,
        activity: ControlActivity,
    ) -> Result<DateTime<Utc>, tonic::Status> {
        // Browser module loads and other parallel controls must not exhaust the
        // CAS retries by racing each other. Serialize only this workspace's
        // admission, retaining no idle lock entries or authority between calls.
        let admission = {
            let mut admissions = self.admissions.lock().map_err(|_| {
                tonic::Status::unavailable("workspace control admission unavailable")
            })?;
            admissions.retain(|_, lock| lock.strong_count() > 0);
            let lock = admissions
                .get(&claim.microvm_uid)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
            admissions.insert(claim.microvm_uid.clone(), Arc::downgrade(&lock));
            lock
        };
        let _admission = admission.lock().await;
        let agents: Api<MicroVM> = Api::namespaced(self.client.clone(), &self.namespace);
        let retry_deadline = tokio::time::Instant::now() + CONTROL_ADMISSION_RETRY_BUDGET;
        let mut backoff_ms = 10;
        loop {
            let agent = agents.get(&claim.microvm_id).await.map_err(|_| {
                tonic::Status::unavailable("workspace control admission unavailable")
            })?;
            if agent.uid().as_deref() != Some(&claim.microvm_uid)
                || agent.spec.runtime_epoch != claim.runtime_epoch
                || agent.metadata.deletion_timestamp.is_some()
                || agent.spec.desired_state != crate::crd::MicroVMDesiredState::Running
                || agent
                    .metadata
                    .annotations
                    .as_ref()
                    .and_then(|a| a.get(ACTIVE_RUN_ANNOTATION))
                    .is_some_and(|value| is_idle_sleep_claim(value))
            {
                return Err(tonic::Status::failed_precondition(
                    "workspace is sleeping or unavailable; resume it explicitly",
                ));
            }
            let version = agent.resource_version().ok_or_else(|| {
                tonic::Status::unavailable("workspace control admission has no resource version")
            })?;
            let now = Utc::now();
            let mut patch = match activity {
                ControlActivity::Interaction => activity_metadata_patch(now),
                ControlActivity::Observation => json!({"metadata": {"annotations": {
                    CONTROL_ADMISSION_ANNOTATION: now.to_rfc3339()
                }}}),
            };
            patch["metadata"]["uid"] = json!(claim.microvm_uid);
            patch["metadata"]["resourceVersion"] = json!(version);
            match agents
                .patch(
                    &claim.microvm_id,
                    &PatchParams::default(),
                    &Patch::Merge(patch),
                )
                .await
            {
                Ok(_) => return Ok(now),
                Err(kube::Error::Api(error)) if error.code == 409 => {
                    // Other replicas and reconcilers do not share the local lock.
                    // Jitter breaks repeated collisions; each retry rechecks sleep.
                    let delay = Duration::from_millis(rand::random_range(5..=backoff_ms));
                    if tokio::time::Instant::now() + delay >= retry_deadline {
                        break;
                    }
                    tokio::time::sleep(delay).await;
                    backoff_ms = (backoff_ms * 2).min(100);
                }
                Err(_) => {
                    return Err(tonic::Status::unavailable(
                        "workspace control activity could not be recorded",
                    ));
                }
            }
        }
        Err(tonic::Status::unavailable(
            "workspace control admission changed concurrently; retry",
        ))
    }

    // Coalesce stream activity writes per connection using the claim-bound CAS.
    // Advance the throttle only after Kubernetes confirms the update so transient
    // failures retry on the next interaction and committed sleep fails closed.
    pub(crate) async fn record_stream_activity(
        &self,
        claim: &crate::slot::Claim,
        last_confirmed: &mut Option<Instant>,
    ) -> Result<(), tonic::Status> {
        if last_confirmed.is_some_and(|at| at.elapsed() < STREAM_ACTIVITY_INTERVAL) {
            return Ok(());
        }
        self.admit_control(claim, ControlActivity::Interaction)
            .await?;
        *last_confirmed = Some(Instant::now());
        Ok(())
    }

    #[cfg(test)]
    pub async fn touch_now(&self, agent_id: &str, now: DateTime<Utc>) -> Result<(), kube::Error> {
        let agents: Api<MicroVM> = Api::namespaced(self.client.clone(), &self.namespace);
        agents
            .patch(
                agent_id,
                &PatchParams::default(),
                &Patch::Merge(activity_metadata_patch(now)),
            )
            .await?;
        Ok(())
    }

    async fn touch_agent_work(
        &self,
        microvm: &MicroVM,
        at: DateTime<Utc>,
    ) -> Result<(), kube::Error> {
        let agents: Api<MicroVM> = Api::namespaced(self.client.clone(), &self.namespace);
        agents
            .patch(
                &microvm.name_any(),
                &PatchParams::default(),
                &Patch::Merge(json!({
                    "metadata": { "uid": microvm.uid(), "resourceVersion": microvm.resource_version(),
                        "annotations": { LAST_AGENT_WORK_ANNOTATION: at.to_rfc3339() } }
                })),
            )
            .await?;
        Ok(())
    }
}

pub fn last_activity_at(microvm: &MicroVM) -> Option<String> {
    last_activity_at_with_ready(microvm, current_ready_at(microvm))
}

pub fn last_activity_at_with_ready(microvm: &MicroVM, ready_at: Option<&str>) -> Option<String> {
    let annotation = microvm
        .metadata
        .annotations
        .as_ref()
        .and_then(|annotations| annotations.get(LAST_ACTIVITY_ANNOTATION))
        .map(String::as_str);
    let agent_work = microvm
        .metadata
        .annotations
        .as_ref()
        .and_then(|annotations| annotations.get(LAST_AGENT_WORK_ANNOTATION))
        .map(String::as_str);
    let status = microvm
        .status
        .as_ref()
        .and_then(|status| status.last_activity_at.as_deref());

    [
        annotation,
        agent_work,
        ready_at,
        status,
        Some(microvm.spec.created_at.as_str()),
    ]
    .into_iter()
    .flatten()
    .filter_map(|value| {
        DateTime::parse_from_rfc3339(value)
            .ok()
            .map(|parsed| (parsed, value))
    })
    .max_by_key(|(parsed, _)| *parsed)
    .map(|(_, value)| value.to_owned())
}

pub fn idle_deadline_passed(microvm: &MicroVM, now: DateTime<Utc>) -> bool {
    if microvm
        .metadata
        .annotations
        .as_ref()
        .is_some_and(|values| values.contains_key(ACTIVE_RUN_ANNOTATION))
    {
        return false;
    }
    effective_idle_deadline_at(microvm).is_some_and(|deadline| deadline <= now)
}

pub fn effective_idle_deadline(microvm: &MicroVM) -> Option<String> {
    effective_idle_deadline_at(microvm).map(|deadline| deadline.to_rfc3339())
}

fn effective_idle_deadline_at(microvm: &MicroVM) -> Option<DateTime<Utc>> {
    let minutes = microvm.spec.power.idle_timeout_minutes;
    if minutes == 0
        || has_active_run_pin(microvm)
        || microvm.spec.desired_state != crate::crd::MicroVMDesiredState::Running
    {
        return None;
    }
    let configured_deadline = DateTime::parse_from_rfc3339(&microvm.spec.idle_deadline)
        .ok()
        .map(|value| value.with_timezone(&Utc));
    let activity_deadline = last_activity_at(microvm)
        .and_then(|value| DateTime::parse_from_rfc3339(&value).ok())
        .map(|value| value.with_timezone(&Utc) + chrono::Duration::minutes(i64::from(minutes)));

    configured_deadline
        .into_iter()
        .chain(activity_deadline)
        .max()
}

fn activity_metadata_patch(now: DateTime<Utc>) -> serde_json::Value {
    json!({
        "metadata": {
            "annotations": {
                LAST_ACTIVITY_ANNOTATION: now.to_rfc3339(),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crd::{
        IDLE_MINUTES, MicroVMArchitecture, MicroVMDesiredState, MicroVMResources, MicroVMSpec,
        MicroVMStatus,
    };
    use http::{Request, Response, StatusCode};
    use kube::client::Body as KubeBody;

    fn test_microvm(now: DateTime<Utc>) -> MicroVM {
        MicroVM::new(
            "agent",
            MicroVMSpec {
                policy_version: 0,
                reservation_id: "33333333-3333-4333-8333-333333333333".into(),
                runtime_epoch: "44444444-4444-4444-8444-444444444444".into(),
                display_name: "Agent".to_owned(),
                owner_hash: "owner".to_owned(),
                desired_state: MicroVMDesiredState::Running,
                image: format!("registry.example/nanoagent@sha256:{}", "a".repeat(64)),
                architecture: MicroVMArchitecture::Amd64,
                resources: MicroVMResources::default(),
                power: Default::default(),
                created_at: (now - chrono::Duration::hours(2)).to_rfc3339(),
                idle_deadline: (now - chrono::Duration::hours(1)).to_rfc3339(),
                slot: None,
            },
        )
    }

    #[test]
    fn activity_heartbeat_updates_metadata_without_mutating_spec() {
        let now = Utc::now();
        let patch = activity_metadata_patch(now);

        assert_eq!(
            patch.pointer(&format!(
                "/metadata/annotations/{}",
                LAST_ACTIVITY_ANNOTATION.replace('/', "~1")
            )),
            Some(&json!(now.to_rfc3339())),
        );
        assert!(patch.get("spec").is_none());
    }

    #[tokio::test]
    async fn activity_heartbeat_has_one_metadata_writer() {
        let now = Utc::now();
        let response_microvm = test_microvm(now);
        let (service, mut handle) =
            tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let client = Client::new(service, "tengri");
        let tracker = ActivityTracker::new(client, "tengri".to_owned());

        let heartbeat = tokio::spawn(async move { tracker.touch_now("agent", now).await });
        let (request, response) = handle
            .next_request()
            .await
            .expect("activity metadata patch");
        assert_eq!(request.method(), http::Method::PATCH);
        assert_eq!(
            request.uri().path(),
            "/apis/runtime.proompteng.ai/v1alpha1/namespaces/tengri/microvms/agent"
        );
        let body: serde_json::Value = serde_json::from_slice(
            &request
                .into_body()
                .collect_bytes()
                .await
                .expect("activity patch body"),
        )
        .expect("activity patch JSON");
        assert_eq!(
            body.pointer(&format!(
                "/metadata/annotations/{}",
                LAST_ACTIVITY_ANNOTATION.replace('/', "~1")
            )),
            Some(&json!(now.to_rfc3339())),
        );
        assert!(body.get("status").is_none());
        response.send_response(
            Response::builder()
                .status(StatusCode::OK)
                .header(http::header::CONTENT_TYPE, "application/json")
                .body(KubeBody::from(
                    serde_json::to_vec(&response_microvm).expect("MicroVM response JSON"),
                ))
                .expect("activity patch response"),
        );

        heartbeat
            .await
            .expect("activity heartbeat task")
            .expect("activity heartbeat result");
        match tokio::time::timeout(Duration::from_millis(50), handle.next_request()).await {
            Err(_) | Ok(None) => {}
            Ok(Some(_)) => {
                panic!("activity heartbeat must not race the controller on the status subresource")
            }
        }
    }

    #[tokio::test]
    async fn observer_admission_preserves_idle_expiry_and_sleep_exclusion() {
        let now = Utc::now();
        let mut agent = test_microvm(now);
        agent.spec.power.idle_timeout_minutes = 1;
        agent.metadata.uid = Some("11111111-1111-4111-8111-111111111111".into());
        agent.metadata.resource_version = Some("1".into());
        let claim = crate::slot::Claim {
            microvm_id: agent.name_any(),
            microvm_uid: agent.uid().unwrap(),
            runtime_epoch: agent.spec.runtime_epoch.clone(),
            epoch: 1,
        };
        let state = Arc::new(Mutex::new(agent));
        let api_state = state.clone();
        let service = tower::service_fn(move |request: Request<KubeBody>| {
            let state = api_state.clone();
            async move {
                if request.method() == http::Method::PATCH {
                    let patch: serde_json::Value =
                        serde_json::from_slice(&request.into_body().collect_bytes().await.unwrap())
                            .unwrap();
                    let mut agent = state.lock().unwrap();
                    assert_eq!(
                        patch["metadata"]["resourceVersion"],
                        agent.resource_version().unwrap()
                    );
                    assert_eq!(patch["metadata"]["uid"], agent.uid().unwrap());
                    for (key, value) in patch["metadata"]["annotations"].as_object().unwrap() {
                        agent
                            .metadata
                            .annotations
                            .get_or_insert_default()
                            .insert(key.clone(), value.as_str().unwrap().into());
                    }
                    agent.metadata.resource_version = Some("2".into());
                }
                let response = serde_json::to_vec(&*state.lock().unwrap()).unwrap();
                Ok::<_, std::convert::Infallible>(
                    Response::builder()
                        .header("content-type", "application/json")
                        .body(KubeBody::from(response))
                        .unwrap(),
                )
            }
        });
        let tracker = ActivityTracker::new(Client::new(service, "tengri"), "tengri".into());
        for _ in 0..3 {
            tracker
                .admit_control(&claim, ControlActivity::Observation)
                .await
                .unwrap();
            assert!(
                idle_deadline_passed(&state.lock().unwrap(), Utc::now()),
                "background observation must not reset idle expiry"
            );
        }
        tracker
            .admit_control(&claim, ControlActivity::Interaction)
            .await
            .unwrap();
        assert!(
            !idle_deadline_passed(&state.lock().unwrap(), Utc::now()),
            "user work must reset idle expiry"
        );
        state
            .lock()
            .unwrap()
            .metadata
            .annotations
            .get_or_insert_default()
            .insert(
                ACTIVE_RUN_ANNOTATION.into(),
                format!("idle-sleep/{}", claim.runtime_epoch),
            );
        assert_eq!(
            tracker
                .admit_control(&claim, ControlActivity::Observation)
                .await
                .unwrap_err()
                .code(),
            tonic::Code::FailedPrecondition
        );
    }

    #[tokio::test(start_paused = true)]
    async fn control_admission_survives_conflicts_from_another_controller() {
        let mut agent = test_microvm(Utc::now());
        agent.metadata.uid = Some("11111111-1111-4111-8111-111111111111".into());
        agent.metadata.resource_version = Some("1".into());
        let claim = crate::slot::Claim {
            microvm_id: agent.name_any(),
            microvm_uid: agent.uid().unwrap(),
            runtime_epoch: agent.spec.runtime_epoch.clone(),
            epoch: 1,
        };
        let (service, mut handle) =
            tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let tracker = ActivityTracker::new(Client::new(service, "tengri"), "tengri".into());
        let admission = tokio::spawn(async move {
            tracker
                .admit_control(&claim, ControlActivity::Interaction)
                .await
        });
        let mut writes = 0;
        let mut recorded = None;
        while let Some((request, response)) = handle.next_request().await {
            let mut status = StatusCode::OK;
            let body = if request.method() == http::Method::GET {
                json!(agent)
            } else {
                assert_eq!(request.method(), http::Method::PATCH);
                let patch: serde_json::Value =
                    serde_json::from_slice(&request.into_body().collect_bytes().await.unwrap())
                        .unwrap();
                assert_eq!(patch["metadata"]["uid"], agent.uid().unwrap());
                assert_eq!(
                    patch["metadata"]["resourceVersion"],
                    agent.resource_version().unwrap()
                );
                writes += 1;
                agent.metadata.resource_version = Some((writes + 1).to_string());
                if writes <= 3 {
                    // Another replica updates the workspace after each GET.
                    status = StatusCode::CONFLICT;
                    json!({"apiVersion":"v1","kind":"Status","status":"Failure","reason":"Conflict","message":"another controller admitted activity","code":409})
                } else {
                    recorded = Some(
                        DateTime::parse_from_rfc3339(
                            patch["metadata"]["annotations"][LAST_ACTIVITY_ANNOTATION]
                                .as_str()
                                .unwrap(),
                        )
                        .unwrap()
                        .with_timezone(&Utc),
                    );
                    json!(agent)
                }
            };
            response.send_response(
                Response::builder()
                    .status(status)
                    .header("content-type", "application/json")
                    .body(KubeBody::from(body.to_string().into_bytes()))
                    .unwrap(),
            );
        }
        assert_eq!(Some(admission.await.unwrap().unwrap()), recorded);
        assert_eq!(writes, 4, "the request must win its own fresh admission");
    }

    #[tokio::test(start_paused = true)]
    async fn control_admission_bounds_continuous_conflict_retries() {
        let mut agent = test_microvm(Utc::now());
        agent.metadata.uid = Some("11111111-1111-4111-8111-111111111111".into());
        agent.metadata.resource_version = Some("1".into());
        let claim = crate::slot::Claim {
            microvm_id: agent.name_any(),
            microvm_uid: agent.uid().unwrap(),
            runtime_epoch: agent.spec.runtime_epoch.clone(),
            epoch: 1,
        };
        let service = tower::service_fn(move |request: Request<KubeBody>| {
            let (status, body) = if request.method() == http::Method::GET {
                (StatusCode::OK, json!(agent))
            } else {
                assert_eq!(request.method(), http::Method::PATCH);
                (
                    StatusCode::CONFLICT,
                    json!({"apiVersion":"v1","kind":"Status","status":"Failure","reason":"Conflict","message":"workspace remains busy","code":409}),
                )
            };
            async move {
                Ok::<_, std::convert::Infallible>(
                    Response::builder()
                        .status(status)
                        .header("content-type", "application/json")
                        .body(KubeBody::from(body.to_string().into_bytes()))
                        .unwrap(),
                )
            }
        });
        let tracker = ActivityTracker::new(Client::new(service, "tengri"), "tengri".into());
        let started = tokio::time::Instant::now();
        assert_eq!(
            tracker
                .admit_control(&claim, ControlActivity::Interaction)
                .await
                .unwrap_err()
                .code(),
            tonic::Code::Unavailable,
        );
        assert!(
            started.elapsed() >= Duration::from_millis(500),
            "conflicts must back off"
        );
        assert!(
            started.elapsed() <= Duration::from_secs(1),
            "conflict retries must remain bounded"
        );
    }

    #[test]
    fn newest_activity_source_extends_the_effective_idle_deadline() {
        let now = Utc::now();
        let now_text = now.to_rfc3339();
        let mut microvm = test_microvm(now);
        microvm.status = Some(MicroVMStatus {
            last_activity_at: Some((now - chrono::Duration::minutes(30)).to_rfc3339()),
            ..MicroVMStatus::default()
        });
        microvm.metadata.annotations = Some(std::collections::BTreeMap::from([(
            LAST_ACTIVITY_ANNOTATION.to_owned(),
            now_text.clone(),
        )]));

        assert_eq!(
            last_activity_at(&microvm).as_deref(),
            Some(now_text.as_str())
        );
        assert_eq!(
            effective_idle_deadline(&microvm).as_deref(),
            Some(
                (now + chrono::Duration::minutes(IDLE_MINUTES))
                    .to_rfc3339()
                    .as_str()
            ),
        );
        assert!(!idle_deadline_passed(&microvm, now));
        assert!(idle_deadline_passed(
            &microvm,
            now + chrono::Duration::minutes(IDLE_MINUTES + 1),
        ));
    }

    #[test]
    fn guest_work_and_user_activity_extend_idle_independently() {
        let now = Utc::now();
        let mut microvm = test_microvm(now);
        microvm.metadata.annotations = Some(std::collections::BTreeMap::from([
            (LAST_ACTIVITY_ANNOTATION.to_owned(), now.to_rfc3339()),
            (
                LAST_AGENT_WORK_ANNOTATION.to_owned(),
                (now - chrono::Duration::minutes(10)).to_rfc3339(),
            ),
        ]));
        assert_eq!(last_activity_at(&microvm), Some(now.to_rfc3339()));
        microvm.metadata.annotations.as_mut().unwrap().insert(
            LAST_AGENT_WORK_ANNOTATION.to_owned(),
            (now + chrono::Duration::minutes(10)).to_rfc3339(),
        );
        assert_eq!(
            last_activity_at(&microvm),
            Some((now + chrono::Duration::minutes(10)).to_rfc3339())
        );
        assert!(!idle_deadline_passed(
            &microvm,
            now + chrono::Duration::minutes(IDLE_MINUTES)
        ));
    }

    #[test]
    fn disabled_idle_sleep_ignores_even_expired_deadlines() {
        let now = Utc::now();
        let mut microvm = test_microvm(now);
        microvm.spec.power.idle_timeout_minutes = 0;
        assert_eq!(effective_idle_deadline(&microvm), None);
        assert!(!idle_deadline_passed(
            &microvm,
            now + chrono::Duration::days(10)
        ));
    }

    #[test]
    fn an_active_run_survives_idle_expiry_and_worker_outage() {
        let now = Utc::now();
        let mut microvm = test_microvm(now);
        microvm.metadata.annotations.get_or_insert_default().insert(
            ACTIVE_RUN_ANNOTATION.into(),
            "11111111-1111-4111-8111-111111111111".into(),
        );
        assert!(!idle_deadline_passed(
            &microvm,
            now + chrono::Duration::days(2)
        ));
        microvm
            .metadata
            .annotations
            .as_mut()
            .unwrap()
            .remove(ACTIVE_RUN_ANNOTATION);
        assert!(idle_deadline_passed(
            &microvm,
            now + chrono::Duration::days(2)
        ));
    }

    #[tokio::test]
    async fn a_stale_idle_decision_cannot_overwrite_a_concurrent_run_pin() {
        let (service, mut handle) =
            tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
        let mut agent = test_microvm(Utc::now());
        agent.metadata.uid = Some("11111111-1111-4111-8111-111111111111".into());
        agent.metadata.resource_version = Some("11".into());
        let claim = tokio::spawn(async move {
            claim_idle_sleep(Client::new(service, "tengri"), "tengri", &agent).await
        });
        let (request, response) = handle.next_request().await.unwrap();
        let patch: serde_json::Value =
            serde_json::from_slice(&request.into_body().collect_bytes().await.unwrap()).unwrap();
        assert_eq!(
            patch["metadata"]["uid"],
            "11111111-1111-4111-8111-111111111111"
        );
        assert_eq!(patch["metadata"]["resourceVersion"], "11");
        assert!(
            patch["metadata"]["annotations"][ACTIVE_RUN_ANNOTATION]
                .as_str()
                .unwrap()
                .starts_with(IDLE_SLEEP_PREFIX)
        );
        response.send_response(Response::builder().status(StatusCode::CONFLICT).header("content-type","application/json").body(KubeBody::from(br#"{"apiVersion":"v1","kind":"Status","status":"Failure","reason":"Conflict","message":"resource version changed","code":409}"#.to_vec())).unwrap());
        let error = claim.await.unwrap().unwrap_err();
        assert!(
            matches!(error.downcast_ref::<kube::Error>(),Some(kube::Error::Api(error)) if error.code==409)
        );
    }

    #[test]
    fn idle_sleep_claims_survive_controller_replacement_and_bind_the_runtime_epoch() {
        let mut agent = test_microvm(Utc::now());
        agent.metadata.annotations.get_or_insert_default().insert(
            ACTIVE_RUN_ANNOTATION.into(),
            format!("{IDLE_SLEEP_PREFIX}{}", agent.spec.runtime_epoch),
        );
        assert!(has_idle_sleep_claim(&agent));
        agent.spec.runtime_epoch = "another-runtime".into();
        assert!(!has_idle_sleep_claim(&agent));
    }

    #[test]
    fn activity_uses_the_selected_idle_timeout() {
        let now = Utc::now();
        let mut microvm = test_microvm(now);
        microvm.spec.power.idle_timeout_minutes = 5;
        microvm.metadata.annotations = Some(std::collections::BTreeMap::from([(
            LAST_ACTIVITY_ANNOTATION.to_owned(),
            now.to_rfc3339(),
        )]));
        assert!(!idle_deadline_passed(
            &microvm,
            now + chrono::Duration::minutes(4)
        ));
        assert!(idle_deadline_passed(
            &microvm,
            now + chrono::Duration::minutes(5)
        ));
    }

    #[test]
    fn current_ready_at_gives_full_interval_after_slow_restore_and_ignores_stale_epochs() {
        let now = Utc::now();
        for timeout_minutes in [1_u32, 2, 5] {
            let mut microvm = test_microvm(now);
            microvm.spec.power.idle_timeout_minutes = timeout_minutes;
            // Restore started 10 minutes ago (already past spec.idle_deadline), but guest only became ready now.
            microvm.spec.idle_deadline =
                (now - chrono::Duration::minutes(10 - i64::from(timeout_minutes))).to_rfc3339();
            microvm.spec.slot = Some(crate::crd::MicroVMSlot {
                name: "slot-1".into(),
                pod_uid: "pod-1".into(),
                pvc_name: "pvc-1".into(),
                pvc_uid: "pvc-uid-1".into(),
                epoch: 1,
            });
            microvm.status = Some(MicroVMStatus {
                phase: crate::crd::MicroVMPhase::Ready,
                guest_ready: true,
                runtime_epoch: microvm.spec.runtime_epoch.clone(),
                pod_uid: Some("pod-1".into()),
                ready_at: Some(now.to_rfc3339()),
                ..MicroVMStatus::default()
            });
            assert!(!idle_deadline_passed(
                &microvm,
                now + chrono::Duration::minutes(i64::from(timeout_minutes))
                    - chrono::Duration::seconds(1),
            ));
            assert!(idle_deadline_passed(
                &microvm,
                now + chrono::Duration::minutes(i64::from(timeout_minutes)),
            ));

            // Stale runtime_epoch or pod_uid cannot extend idle from a previous activation.
            let mut stale_epoch = microvm.clone();
            stale_epoch.status.as_mut().unwrap().runtime_epoch =
                "55555555-5555-4555-8555-555555555555".into();
            assert!(current_ready_at(&stale_epoch).is_none());
            assert!(idle_deadline_passed(&stale_epoch, now));

            let mut stale_pod = microvm.clone();
            stale_pod.status.as_mut().unwrap().pod_uid = Some("pod-old".into());
            assert!(current_ready_at(&stale_pod).is_none());
            assert!(idle_deadline_passed(&stale_pod, now));
        }

        // Pinned active runs and sleeping workspaces expose no countdown deadline.
        let mut pinned = test_microvm(now);
        pinned.metadata.annotations.get_or_insert_default().insert(
            ACTIVE_RUN_ANNOTATION.into(),
            r#"["11111111-1111-4111-8111-111111111111"]"#.into(),
        );
        assert!(effective_idle_deadline(&pinned).is_none());

        let mut sleeping = test_microvm(now);
        sleeping.spec.desired_state = crate::crd::MicroVMDesiredState::Sleeping;
        assert!(effective_idle_deadline(&sleeping).is_none());
    }

    #[tokio::test]
    async fn record_stream_activity_coalesces_only_on_success_and_fails_closed_on_sleep() {
        let now = Utc::now();
        let mut agent = test_microvm(now);
        agent.metadata.uid = Some("11111111-1111-4111-8111-111111111111".into());
        agent.metadata.resource_version = Some("1".into());
        let claim = crate::slot::Claim {
            microvm_id: agent.name_any(),
            microvm_uid: agent.uid().unwrap(),
            runtime_epoch: agent.spec.runtime_epoch.clone(),
            epoch: 1,
        };
        let state = Arc::new(Mutex::new((agent, 1_u64, true, 0_usize)));
        let api_state = state.clone();
        let service = tower::service_fn(move |request: Request<KubeBody>| {
            let state = api_state.clone();
            async move {
                let is_patch = request.method() == http::Method::PATCH;
                let patch_bytes = if is_patch {
                    Some(request.into_body().collect_bytes().await.unwrap())
                } else {
                    None
                };
                let mut guard = state.lock().unwrap();
                if let Some(patch_bytes) = patch_bytes {
                    guard.3 += 1;
                    if guard.2 {
                        guard.2 = false;
                        return Ok::<_, std::convert::Infallible>(
                            Response::builder()
                                .status(StatusCode::SERVICE_UNAVAILABLE)
                                .header("content-type", "application/json")
                                .body(KubeBody::from(
                                    br#"{"apiVersion":"v1","kind":"Status","status":"Failure","message":"unavailable","code":503}"#.to_vec(),
                                ))
                                .unwrap(),
                        );
                    }
                    let patch: serde_json::Value = serde_json::from_slice(&patch_bytes).unwrap();
                    assert_eq!(patch["metadata"]["uid"], guard.0.uid().unwrap());
                    assert_eq!(
                        patch["metadata"]["resourceVersion"],
                        guard.0.resource_version().unwrap()
                    );
                    for (key, value) in patch["metadata"]["annotations"].as_object().unwrap() {
                        guard
                            .0
                            .annotations_mut()
                            .insert(key.clone(), value.as_str().unwrap().into());
                    }
                    guard.1 += 1;
                    guard.0.metadata.resource_version = Some(guard.1.to_string());
                }
                let body = serde_json::to_vec(&guard.0).unwrap();
                Ok(Response::builder()
                    .header("content-type", "application/json")
                    .body(KubeBody::from(body))
                    .unwrap())
            }
        });
        let tracker = ActivityTracker::new(Client::new(service, "tengri"), "tengri".into());
        let mut last_confirmed = None;

        // First call hits transient 503 and MUST NOT advance last_confirmed.
        assert_eq!(
            tracker
                .record_stream_activity(&claim, &mut last_confirmed)
                .await
                .unwrap_err()
                .code(),
            tonic::Code::Unavailable
        );
        assert!(last_confirmed.is_none());

        // Immediate retry succeeds and advances throttle; a subsequent call within 10s coalesces.
        tracker
            .record_stream_activity(&claim, &mut last_confirmed)
            .await
            .unwrap();
        assert!(last_confirmed.is_some());
        let patches_after_success = state.lock().unwrap().3;
        tracker
            .record_stream_activity(&claim, &mut last_confirmed)
            .await
            .unwrap();
        assert_eq!(state.lock().unwrap().3, patches_after_success);

        // Once the window expires and idle-sleep claims the workspace, activity fails closed.
        last_confirmed = Some(Instant::now() - STREAM_ACTIVITY_INTERVAL);
        state.lock().unwrap().0.annotations_mut().insert(
            ACTIVE_RUN_ANNOTATION.into(),
            format!("{IDLE_SLEEP_PREFIX}{}", claim.runtime_epoch),
        );
        assert_eq!(
            tracker
                .record_stream_activity(&claim, &mut last_confirmed)
                .await
                .unwrap_err()
                .code(),
            tonic::Code::FailedPrecondition
        );
    }
}
