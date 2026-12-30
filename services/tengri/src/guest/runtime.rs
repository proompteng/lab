use anyhow::Context;
use kube::{Resource, ResourceExt, api::ObjectMeta};
use serde::Deserialize;

use crate::{
    crd::{MicroVM, MicroVMDesiredState, MicroVMPhase},
    slot::Claim,
};

#[derive(Clone, Debug, Deserialize, Resource)]
#[cfg_attr(test, derive(serde::Serialize))]
#[resource(inherit = "MicroVM")]
pub(crate) struct GuestRuntime {
    pub metadata: ObjectMeta,
    pub spec: RuntimeSpec,
    pub status: Option<RuntimeStatus>,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(serde::Serialize))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeSpec {
    pub runtime_epoch: String,
    pub desired_state: MicroVMDesiredState,
    pub slot: Option<RuntimeSlot>,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(serde::Serialize))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeSlot {
    pub name: String,
    pub pod_uid: String,
    pub epoch: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[cfg_attr(test, derive(serde::Serialize))]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeStatus {
    pub phase: MicroVMPhase,
    #[serde(default)]
    pub guest_ready: bool,
    #[serde(default)]
    pub observed_generation: i64,
    pub pod_uid: Option<String>,
    pub pod_ip: Option<String>,
}

impl GuestRuntime {
    pub fn paused(&self) -> bool {
        self.spec.desired_state == MicroVMDesiredState::Sleeping
            && self
                .status
                .as_ref()
                .is_some_and(|s| s.phase == MicroVMPhase::Sleeping)
    }

    pub fn ready_status(&self) -> Option<&RuntimeStatus> {
        self.status.as_ref().filter(|status| {
            self.metadata.deletion_timestamp.is_none()
                && status.phase == MicroVMPhase::Ready
                && status.guest_ready
                && status.observed_generation >= self.metadata.generation.unwrap_or_default()
        })
    }

    pub fn claim(&self) -> anyhow::Result<Claim> {
        let claim = Claim {
            microvm_id: self.name_any(),
            microvm_uid: self.uid().context("MicroVM has no UID")?,
            epoch: self
                .spec
                .slot
                .as_ref()
                .context("agent has no prepared slot")?
                .epoch,
            runtime_epoch: self.spec.runtime_epoch.clone(),
        };
        claim.validate()?;
        Ok(claim)
    }
}
