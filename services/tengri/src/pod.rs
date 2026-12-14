use std::collections::BTreeMap;

use k8s_openapi::{
    api::core::v1::{PersistentVolumeClaim, Pod, Secret},
    apimachinery::pkg::apis::meta::v1::OwnerReference,
};
use kube::{ResourceExt, api::ObjectMeta};
use rand::distr::{Alphanumeric, SampleString};
use serde_json::json;

use crate::crd::{MicroVM, MicroVMArchitecture, WORKSPACE_GIB};

pub const FINALIZER_NAME: &str = "runtime.proompteng.ai/finalizer";
pub const STORAGE_LAYOUT_ANNOTATION: &str = "runtime.proompteng.ai/storage-layout";
pub const SINGLE_MOUNT_STORAGE_LAYOUT: &str = "home-workspace-v2";
pub const STORAGE_CLASS: &str = "rook-ceph-block";
pub const PERSISTENT_BLOCK_INITIALIZATION_ANNOTATION: &str =
    "runtime.proompteng.ai/persistent-block-initialization";
pub const SLOT_SELECTOR: &str = "app.kubernetes.io/name=tengri-slot";
pub const HOME_NAME_ANNOTATION: &str = "runtime.proompteng.ai/home-name";
pub const HOME_UID_ANNOTATION: &str = "runtime.proompteng.ai/home-uid";
pub const POD_UID_ANNOTATION: &str = "runtime.proompteng.ai/pod-uid";
pub const IMAGE_ANNOTATION: &str = "runtime.proompteng.ai/image";

pub fn metadata(namespace: &str, name: &str) -> ObjectMeta {
    ObjectMeta {
        name: Some(name.into()),
        namespace: Some(namespace.into()),
        labels: Some(BTreeMap::from([
            ("app.kubernetes.io/name".into(), "tengri-slot".into()),
            ("app.kubernetes.io/part-of".into(), "tengri".into()),
        ])),
        ..Default::default()
    }
}

pub fn bootstrap_secret_name(slot: &str) -> String {
    format!("{slot}-bootstrap")
}
pub fn pvc_name(slot: &str) -> String {
    format!("{slot}-home")
}

pub fn build_secret(namespace: &str, slot: &str) -> Secret {
    Secret {
        metadata: metadata(namespace, &bootstrap_secret_name(slot)),
        immutable: Some(true),
        string_data: Some(BTreeMap::from([(
            "token".into(),
            Alphanumeric.sample_string(&mut rand::rng(), 64),
        )])),
        type_: Some("Opaque".into()),
        ..Default::default()
    }
}

pub fn build_pvc(namespace: &str, slot: &str) -> PersistentVolumeClaim {
    let mut metadata = metadata(namespace, &pvc_name(slot));
    metadata.annotations = Some(BTreeMap::from([(
        PERSISTENT_BLOCK_INITIALIZATION_ANNOTATION.into(),
        "pending".into(),
    )]));
    serde_json::from_value(json!({"metadata": metadata, "spec": {
        "accessModes": ["ReadWriteOnce"], "storageClassName": STORAGE_CLASS, "volumeMode": "Block",
        "resources": {"requests": {"storage": format!("{WORKSPACE_GIB}Gi")}}
    }}))
    .expect("valid fixed home PVC")
}

pub fn validate_home(claim: &PersistentVolumeClaim) -> anyhow::Result<()> {
    use anyhow::{Context, ensure};
    let spec = claim.spec.as_ref().context("home PVC has no spec")?;
    ensure!(
        spec.storage_class_name.as_deref() == Some(STORAGE_CLASS)
            && spec.volume_mode.as_deref() == Some("Block")
            && spec
                .access_modes
                .as_ref()
                .is_some_and(|m| m == &["ReadWriteOnce"])
            && spec
                .resources
                .as_ref()
                .and_then(|r| r.requests.as_ref())
                .and_then(|r| r.get("storage"))
                .is_some_and(|q| q.0 == format!("{WORKSPACE_GIB}Gi")),
        "home PVC violates the private {WORKSPACE_GIB} GiB raw-block contract"
    );
    Ok(())
}

pub fn owned_metadata(mut metadata: ObjectMeta, microvm: &MicroVM) -> ObjectMeta {
    metadata.owner_references = Some(vec![OwnerReference {
        api_version: "runtime.proompteng.ai/v1alpha1".into(),
        kind: "MicroVM".into(),
        name: microvm.name_any(),
        uid: microvm.uid().expect("persisted MicroVM UID"),
        controller: Some(true),
        block_owner_deletion: Some(true),
    }]);
    metadata
}

pub fn build_slot_pod(
    namespace: &str,
    name: &str,
    guest_image: &str,
    runtime_image: &str,
    architecture: MicroVMArchitecture,
    home: &PersistentVolumeClaim,
) -> Pod {
    let mut metadata = metadata(namespace, name);
    metadata
        .labels
        .as_mut()
        .unwrap()
        .insert("spiffe.io/spire-managed-identity".into(), "true".into());
    metadata.annotations = Some(BTreeMap::from([(
        "sidecar.istio.io/inject".into(),
        "false".into(),
    )]));
    let pvc_uid = home.uid().expect("persisted home PVC UID");
    let initialized = home
        .metadata
        .annotations
        .as_ref()
        .and_then(|a| a.get(PERSISTENT_BLOCK_INITIALIZATION_ANNOTATION))
        .is_some_and(|value| value == "complete");
    let telemetry = json!([
        {"name": "SENTRY_DSN", "valueFrom": {"configMapKeyRef": {"name": "tengri-observability", "key": "SENTRY_DSN"}}},
        {"name": "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "valueFrom": {"configMapKeyRef": {"name": "tengri-observability", "key": "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"}}},
        {"name": "NANOAGENT_SENTRY_DSN", "valueFrom": {"configMapKeyRef": {"name": "tengri-observability", "key": "NANOAGENT_SENTRY_DSN"}}}
    ]);
    let pod_name = json!({"name": "TENGRI_POD_NAME", "valueFrom": {"fieldRef": {"fieldPath": "metadata.name"}}});
    let env = json!([
        {"name": "TENGRI_NAMESPACE", "valueFrom": {"fieldRef": {"fieldPath": "metadata.namespace"}}},
        {"name": "TENGRI_POD_UID", "valueFrom": {"fieldRef": {"fieldPath": "metadata.uid"}}},
        {"name": "TENGRI_PVC_UID", "value": pvc_uid},
        {"name": "TENGRI_GUEST_IMAGE", "value": guest_image},
        {"name": "TENGRI_GUEST_VERIFICATION_KEY_FILE", "value": "/var/run/tengri/guest-verification/key"},
        {"name": "TENGRI_GUEST_RECOVERY_GENERATION_FILE", "value": "/var/run/tengri/guest-verification/recovery-generation"},
        {"name": "TENGRI_INITIALIZE_HOME", "value": if initialized {"false"} else {"true"}},
        telemetry[0], telemetry[1], telemetry[2], pod_name
    ]);
    let restricted = json!({"allowPrivilegeEscalation": false, "readOnlyRootFilesystem": true,
        "privileged": false, "runAsNonRoot": true, "runAsUser": 65532, "runAsGroup": 65532,
        "capabilities": {"drop": ["ALL"]}, "seccompProfile": {"type": "RuntimeDefault"}});
    let mut network = restricted.clone();
    network["runAsNonRoot"] = json!(false);
    network["runAsUser"] = json!(0);
    network["capabilities"]["add"] = json!(["NET_ADMIN"]);
    let mut runner = network.clone();
    runner["capabilities"]["add"] = json!(["MKNOD", "SETUID", "SETGID"]);
    runner["seccompProfile"] =
        json!({"type": "Localhost", "localhostProfile": "profiles/tengri-runner.json"});
    serde_json::from_value(json!({"metadata": metadata, "spec": {
        "serviceAccountName": "tengri-slot", "automountServiceAccountToken": false,
        "enableServiceLinks": false, "terminationGracePeriodSeconds": 30,
        "securityContext": {"fsGroup": 65532, "seccompProfile": {"type": "RuntimeDefault"}},
        "nodeSelector": {"kubernetes.io/arch": architecture.kubernetes_label()},
        "initContainers": [
            {"name": "guest-artifacts", "image": guest_image, "command": ["/bin/cp", "/guest/rootfs.ext4", "/guest/vmlinux", "/artifacts/"],
                "securityContext": restricted, "resources": {"requests": {"cpu": "100m", "memory": "64Mi"}, "limits": {"cpu": "1", "memory": "3Gi"}},
                "volumeMounts": [{"name": "artifacts", "mountPath": "/artifacts"}]},
            {"name": "tap", "image": runtime_image, "command": ["/usr/local/bin/tengri-network"],
                "env": [telemetry[1]],
                "securityContext": network, "resources": {"requests": {"cpu": "10m", "memory": "16Mi"}, "limits": {"cpu": "100m", "memory": "64Mi", "runtime.proompteng.ai/kvm-tun": "1"}}}
        ],
        "containers": [
            {"name": "supervisor", "image": runtime_image, "args": ["slot-supervisor"],
                "env": [env[0], env[1], env[4], env[5], telemetry[0], telemetry[1], pod_name, {"name": "SPIFFE_ENDPOINT_SOCKET", "value": "unix:///spiffe-workload-api/spire-agent.sock"},
                    {"name": "SPIFFE_TRUST_DOMAIN", "value": "proompteng.ai"},
                    {"name": "TENGRI_DATABASE_DSN", "value": "host=ofz-db-rw.ofz.svc.cluster.local port=5432 dbname=tengri_control user=tengri_supervisor sslmode=require"},
                    {"name": "TENGRI_DATABASE_PASSWORD_FILE", "value": "/var/run/tengri/database/password"},
                    {"name": "TENGRI_DATABASE_CA_FILE", "value": "/var/run/tengri/database-ca/ca.crt"}],
                "ports": [{"name": "guest-api", "containerPort": 8443}, {"name": "health", "containerPort": 8080}],
                "securityContext": restricted,
                "resources": {"requests": {"cpu": "50m", "memory": "64Mi"}, "limits": {"cpu": "250m", "memory": "128Mi"}},
                "readinessProbe": {"httpGet": {"path": "/readyz", "port": "health"}, "periodSeconds": 1, "timeoutSeconds": 3, "failureThreshold": 3},
                "livenessProbe": {"httpGet": {"path": "/livez", "port": "health"}, "periodSeconds": 5, "timeoutSeconds": 1, "failureThreshold": 3},
                "volumeMounts": [{"name": "sockets", "mountPath": "/run/tengri"},
                    {"name": "workload-api", "mountPath": "/spiffe-workload-api", "readOnly": true},
                    {"name": "runtime-database", "mountPath": "/var/run/tengri/database", "readOnly": true},
                    {"name": "database-ca", "mountPath": "/var/run/tengri/database-ca", "readOnly": true},
                    {"name": "guest-verification", "mountPath": "/var/run/tengri/guest-verification", "readOnly": true}]},
            {"name": "runner", "image": runtime_image, "args": ["slot-runner"], "env": env,
                "securityContext": runner,
                "resources": {"requests": {"cpu": "4", "memory": "12Gi", "ephemeral-storage": "26Gi"},
                    "limits": {"cpu": "4", "memory": "12Gi", "ephemeral-storage": "26Gi", "runtime.proompteng.ai/kvm-tun": "1"}},
                "volumeDevices": [{"name": "home", "devicePath": "/dev/tengri-home"}],
                "volumeMounts": [{"name": "snapshots", "mountPath": "/var/lib/tengri"}, {"name": "sockets", "mountPath": "/run/tengri"},
                    {"name": "artifacts", "mountPath": "/guest", "readOnly": true}, {"name": "bootstrap", "mountPath": "/run/guest-bootstrap", "readOnly": true},
                    {"name": "guest-verification", "mountPath": "/var/run/tengri/guest-verification", "readOnly": true}]}
        ],
        "volumes": [
            {"name": "home", "persistentVolumeClaim": {"claimName": home.name_any()}},
            {"name": "snapshots", "emptyDir": {"sizeLimit": "24Gi"}}, {"name": "sockets", "emptyDir": {"sizeLimit": "1Mi"}},
            {"name": "artifacts", "emptyDir": {"sizeLimit": "2Gi"}},
            {"name": "bootstrap", "secret": {"secretName": bootstrap_secret_name(name), "defaultMode": 288}},
            {"name": "guest-verification", "secret": {"secretName": "tengri-guest-verification", "defaultMode": 288,
                "items": [{"key": "key", "path": "key"}, {"key": "recovery-generation", "path": "recovery-generation"}]}},
            {"name": "runtime-database", "secret": {"secretName": "tengri-supervisor-db", "defaultMode": 288}},
            {"name": "database-ca", "secret": {"secretName": "ofz-database-ca", "defaultMode": 288}},
            {"name": "workload-api", "csi": {"driver": "csi.spiffe.io", "readOnly": true}}
        ]
    }})).expect("valid fixed slot Pod")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_requires_the_fixed_capacity_without_replacing_its_identity() {
        let mut home = build_pvc("tengri", "test-slot");
        home.metadata.uid = Some("retained-home-uid".into());
        validate_home(&home).unwrap();
        assert_eq!(home.uid().as_deref(), Some("retained-home-uid"));
        let requests = home
            .spec
            .as_mut()
            .unwrap()
            .resources
            .as_mut()
            .unwrap()
            .requests
            .as_mut()
            .unwrap();
        requests.get_mut("storage").unwrap().0 = "16Gi".into();
        assert!(validate_home(&home).is_err());
    }

    #[test]
    fn slot_readiness_probe_covers_supervisor_deadline() {
        let mut home = build_pvc("tengri", "test-slot");
        home.metadata.uid = Some("home-uid".into());
        let pod = build_slot_pod(
            "tengri",
            "test-slot",
            "guest-image",
            "runtime-image",
            MicroVMArchitecture::Amd64,
            &home,
        );
        let spec = pod.spec.unwrap();
        let supervisor = spec
            .containers
            .iter()
            .find(|c| c.name == "supervisor")
            .unwrap();
        let probe = supervisor.readiness_probe.as_ref().unwrap();
        assert_eq!(
            probe.http_get.as_ref().unwrap().path.as_deref(),
            Some("/readyz")
        );
        let probe_timeout =
            std::time::Duration::from_secs(probe.timeout_seconds.unwrap().try_into().unwrap());
        assert!(
            probe_timeout > crate::slot::supervisor::READINESS_TIMEOUT,
            "the kubelet must leave time for the supervisor's complete check and response"
        );
    }

    #[test]
    fn slot_memory_covers_guest_ram_host_cache_and_artifact_copy() {
        fn bytes(quantity: &str) -> u64 {
            for (suffix, multiplier) in [("Gi", 1_u64 << 30), ("Mi", 1_u64 << 20)] {
                if let Some(number) = quantity.strip_suffix(suffix) {
                    return number.parse::<u64>().unwrap() * multiplier;
                }
            }
            panic!("unsupported memory quantity");
        }
        let mut home = build_pvc("tengri", "test-slot");
        home.metadata.uid = Some("home-uid".into());
        let spec = build_slot_pod(
            "tengri",
            "test-slot",
            "guest-image",
            "runtime-image",
            MicroVMArchitecture::Amd64,
            &home,
        )
        .spec
        .unwrap();
        let runner = spec.containers.iter().find(|c| c.name == "runner").unwrap();
        let resources = runner.resources.as_ref().unwrap();
        let limit = bytes(&resources.limits.as_ref().unwrap()["memory"].0);
        assert_eq!(
            limit,
            bytes(&resources.requests.as_ref().unwrap()["memory"].0)
        );
        // An awake production guest exhausted 9 GiB with 2.1 GiB of charged file cache.
        assert!(limit >= (u64::from(crate::crd::MEMORY_MIB) << 20) + (4 << 30));
        let copier = &spec.init_containers.as_ref().unwrap()[0];
        let copy_memory = &copier.resources.as_ref().unwrap().limits.as_ref().unwrap()["memory"].0;
        let artifacts = spec
            .volumes
            .as_ref()
            .unwrap()
            .iter()
            .find(|v| v.name == "artifacts")
            .unwrap();
        let artifact_capacity = &artifacts
            .empty_dir
            .as_ref()
            .unwrap()
            .size_limit
            .as_ref()
            .unwrap()
            .0;
        assert!(bytes(copy_memory) >= bytes(artifact_capacity));
    }

    #[test]
    fn slot_keeps_host_credentials_and_snapshot_disks_separate() {
        let mut home = build_pvc("tengri", "test-slot");
        home.metadata.uid = Some("home-uid".into());
        let pod = build_slot_pod(
            "tengri",
            "test-slot",
            "guest@sha256:aaa",
            "runtime@sha256:bbb",
            MicroVMArchitecture::Amd64,
            &home,
        );
        let spec = pod.spec.unwrap();
        assert!(spec.runtime_class_name.is_none());
        assert_eq!(spec.automount_service_account_token, Some(false));
        assert!(
            spec.host_network != Some(true)
                && spec.host_pid != Some(true)
                && spec.share_process_namespace != Some(true)
        );
        let supervisor = &spec.containers[0];
        let runner = &spec.containers[1];
        for container in [supervisor, runner] {
            for (name, path) in [
                ("TENGRI_NAMESPACE", "metadata.namespace"),
                ("TENGRI_POD_NAME", "metadata.name"),
                ("TENGRI_POD_UID", "metadata.uid"),
            ] {
                let identity = container
                    .env
                    .as_ref()
                    .unwrap()
                    .iter()
                    .find(|entry| entry.name == name)
                    .and_then(|entry| entry.value_from.as_ref())
                    .and_then(|source| source.field_ref.as_ref());
                assert_eq!(identity.map(|field| field.field_path.as_str()), Some(path));
            }
        }
        let profile = runner
            .security_context
            .as_ref()
            .unwrap()
            .seccomp_profile
            .as_ref()
            .unwrap();
        assert_eq!(profile.type_, "Localhost");
        assert_eq!(
            profile.localhost_profile.as_deref(),
            Some("profiles/tengri-runner.json")
        );
        for container in std::iter::once(supervisor).chain(spec.init_containers.as_ref().unwrap()) {
            let profile = container
                .security_context
                .as_ref()
                .unwrap()
                .seccomp_profile
                .as_ref()
                .unwrap();
            assert_eq!(profile.type_, "RuntimeDefault");
            assert!(profile.localhost_profile.is_none());
        }
        let database_dsn = supervisor
            .env
            .as_ref()
            .unwrap()
            .iter()
            .find(|entry| entry.name == "TENGRI_DATABASE_DSN");
        assert_eq!(
            database_dsn.and_then(|entry| entry.value.as_deref()),
            Some(
                "host=ofz-db-rw.ofz.svc.cluster.local port=5432 dbname=tengri_control user=tengri_supervisor sslmode=require"
            )
        );
        for (variable, path, volume) in [
            (
                "TENGRI_DATABASE_PASSWORD_FILE",
                "/var/run/tengri/database/password",
                "runtime-database",
            ),
            (
                "TENGRI_DATABASE_CA_FILE",
                "/var/run/tengri/database-ca/ca.crt",
                "database-ca",
            ),
        ] {
            assert_eq!(
                supervisor
                    .env
                    .as_ref()
                    .unwrap()
                    .iter()
                    .find(|entry| entry.name == variable)
                    .and_then(|entry| entry.value.as_deref()),
                Some(path)
            );
            assert!(
                supervisor
                    .volume_mounts
                    .as_ref()
                    .unwrap()
                    .iter()
                    .any(|mount| mount.name == volume
                        && mount.read_only == Some(true)
                        && path.starts_with(&mount.mount_path))
            );
            assert!(
                !runner
                    .volume_mounts
                    .as_ref()
                    .unwrap()
                    .iter()
                    .any(|mount| mount.name == volume)
            );
            assert!(
                spec.volumes
                    .as_ref()
                    .unwrap()
                    .iter()
                    .any(|mounted| mounted.name == volume && mounted.secret.is_some())
            );
        }
        let verification = spec
            .volumes
            .as_ref()
            .unwrap()
            .iter()
            .find(|volume| volume.name == "guest-verification")
            .unwrap()
            .secret
            .as_ref()
            .unwrap();
        assert_eq!(
            verification.secret_name.as_deref(),
            Some("tengri-guest-verification")
        );
        let keys = verification.items.as_ref().unwrap();
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[0].key, "key");
        assert_eq!(keys[1].key, "recovery-generation");
        assert!(runner.volume_mounts.as_ref().unwrap().iter().any(|mount| {
            mount.name == "guest-verification"
                && mount.mount_path == "/var/run/tengri/guest-verification"
                && mount.read_only == Some(true)
        }));
        assert_eq!(
            runner
                .env
                .as_ref()
                .unwrap()
                .iter()
                .find(|entry| entry.name == "TENGRI_GUEST_VERIFICATION_KEY_FILE")
                .and_then(|entry| entry.value.as_deref()),
            Some("/var/run/tengri/guest-verification/key")
        );
        assert!(spec.volumes.as_ref().unwrap().iter().all(|volume| {
            volume
                .secret
                .as_ref()
                .and_then(|secret| secret.secret_name.as_deref())
                != Some("tengri-guest-signing")
        }));
        assert!(
            !supervisor
                .volume_mounts
                .as_ref()
                .unwrap()
                .iter()
                .any(|m| m.name == "snapshots" || m.name == "home")
        );
        assert!(
            !runner
                .volume_mounts
                .as_ref()
                .unwrap()
                .iter()
                .any(|m| m.name == "workload-api")
        );
        assert_eq!(
            runner
                .security_context
                .as_ref()
                .unwrap()
                .capabilities
                .as_ref()
                .unwrap()
                .add,
            Some(vec!["MKNOD".into(), "SETUID".into(), "SETGID".into()])
        );
        assert_eq!(
            runner.volume_devices.as_ref().unwrap()[0].device_path,
            "/dev/tengri-home"
        );
    }
}
