use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::RngCore;
use sha2::{Digest, Sha256};
use tonic::Status;
use uuid::Uuid;

pub const EXECUTION_RESULT_KEY_FILE_ENV: &str = "OFZ_EXECUTION_RESULT_KEY_FILE";
pub const EXECUTION_RESULT_KEY_BYTES: usize = 32;
pub const MAX_PROTECTED_RESULT_BYTES: usize = 262_144;
pub const MIN_RESULT_RETENTION_SECS: u64 = 1;
pub const MAX_RESULT_RETENTION_SECS: u64 = 86_400;
pub const MAX_WORKSPACE_RESULTS: i64 = 256;
pub const MAX_WORKSPACE_RESULT_BYTES: i64 = 16 * 1024 * 1024;
pub const MAX_TOTAL_RESULTS: i64 = 2048;
pub const MAX_TOTAL_RESULT_BYTES: i64 = 64 * 1024 * 1024;

const SEAL_OVERHEAD: usize = 28;
const AAD_DOMAIN: &[u8] = b"ofz.platform-execution-result.v1";

#[derive(Clone)]
pub struct ResultStore {
    cipher: Option<Aes256Gcm>,
}

pub(crate) struct ResultBinding<'a> {
    pub operation_id: Uuid,
    pub workspace_id: Uuid,
    pub owner_kind: &'a str,
    pub owner_id: &'a str,
    pub client_service: &'a str,
    pub request_hash: &'a [u8],
    pub result_hash: &'a [u8],
    pub result_ref_hash: &'a [u8],
    pub content_type: &'a str,
    pub byte_length: usize,
    pub expires_at_ms: i64,
}

impl ResultBinding<'_> {
    fn aad(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(256);
        let push_slice = |buf: &mut Vec<u8>, bytes: &[u8]| {
            buf.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
            buf.extend_from_slice(bytes);
        };
        push_slice(&mut out, AAD_DOMAIN);
        push_slice(&mut out, self.operation_id.as_bytes());
        push_slice(&mut out, self.workspace_id.as_bytes());
        push_slice(&mut out, self.owner_kind.as_bytes());
        push_slice(&mut out, self.owner_id.as_bytes());
        push_slice(&mut out, self.client_service.as_bytes());
        push_slice(&mut out, self.request_hash);
        push_slice(&mut out, self.result_hash);
        push_slice(&mut out, self.result_ref_hash);
        push_slice(&mut out, self.content_type.as_bytes());
        out.extend_from_slice(&(self.byte_length as u64).to_be_bytes());
        out.extend_from_slice(&self.expires_at_ms.to_be_bytes());
        out
    }
}

impl ResultStore {
    pub fn disabled() -> Self {
        Self { cipher: None }
    }

    pub fn new(key: &[u8]) -> Result<Self, Status> {
        if key.len() != EXECUTION_RESULT_KEY_BYTES {
            return Err(Status::failed_precondition(
                "execution result encryption key must contain 32 bytes",
            ));
        }
        if key.iter().all(|byte| *byte == 0) {
            return Err(Status::failed_precondition(
                "execution result encryption key must not be all zeros",
            ));
        }
        let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| {
            Status::failed_precondition("execution result encryption key must contain 32 bytes")
        })?;
        Ok(Self {
            cipher: Some(cipher),
        })
    }

    /// Loads a 32-byte raw AES-256-GCM key from disk, following symlinks so Kubernetes
    /// projected Secret mounts (`..data/...`) work transparently. Never includes key
    /// bytes in any error message.
    pub fn from_path(path: &std::path::Path) -> anyhow::Result<Self> {
        let raw_path = path.to_string_lossy();
        if raw_path.trim().is_empty() {
            anyhow::bail!("execution result encryption key file path must not be empty");
        }
        let metadata = std::fs::metadata(path).map_err(|error| {
            anyhow::anyhow!(
                "inspect execution result encryption key file {}: {error}",
                path.display()
            )
        })?;
        if !metadata.is_file() {
            anyhow::bail!(
                "execution result encryption key path {} must reference a regular file",
                path.display()
            );
        }
        let key = std::fs::read(path).map_err(|error| {
            anyhow::anyhow!(
                "read execution result encryption key file {}: {error}",
                path.display()
            )
        })?;
        if key.len() != EXECUTION_RESULT_KEY_BYTES {
            anyhow::bail!(
                "execution result encryption key file {} must contain exactly {} raw bytes (got {})",
                path.display(),
                EXECUTION_RESULT_KEY_BYTES,
                key.len()
            );
        }
        Ok(Self::new(&key)?)
    }

    fn from_env_value(value: Result<String, std::env::VarError>) -> anyhow::Result<Self> {
        match value {
            Ok(path) => {
                if path.trim().is_empty() {
                    anyhow::bail!(
                        "{EXECUTION_RESULT_KEY_FILE_ENV} must not be empty when configured"
                    );
                }
                Self::from_path(std::path::Path::new(&path))
            }
            Err(std::env::VarError::NotPresent) => Ok(Self::disabled()),
            Err(error) => Err(error.into()),
        }
    }

    pub fn from_environment() -> anyhow::Result<Self> {
        Self::from_env_value(std::env::var(EXECUTION_RESULT_KEY_FILE_ENV))
    }

    pub fn is_enabled(&self) -> bool {
        self.cipher.is_some()
    }

    pub(crate) fn generate_reference() -> (String, Vec<u8>) {
        let mut raw = [0u8; 32];
        rand::rng().fill_bytes(&mut raw);
        let reference = URL_SAFE_NO_PAD.encode(raw);
        let ref_hash = Sha256::digest(reference.as_bytes()).to_vec();
        (reference, ref_hash)
    }

    pub(crate) fn validate_reference(value: &str) -> Result<Vec<u8>, Status> {
        let decoded = URL_SAFE_NO_PAD
            .decode(value)
            .map_err(|_| Status::invalid_argument("invalid opaque result reference"))?;
        if value.len() != 43 || decoded.len() != 32 || URL_SAFE_NO_PAD.encode(&decoded) != value {
            return Err(Status::invalid_argument("invalid opaque result reference"));
        }
        Ok(Sha256::digest(value.as_bytes()).to_vec())
    }

    pub(crate) fn seal(
        &self,
        binding: &ResultBinding<'_>,
        plaintext: &[u8],
    ) -> Result<Vec<u8>, Status> {
        let cipher = self.cipher.as_ref().ok_or_else(|| {
            Status::failed_precondition("protected execution result storage is not configured")
        })?;
        if plaintext.len() > MAX_PROTECTED_RESULT_BYTES || plaintext.len() != binding.byte_length {
            return Err(Status::invalid_argument(
                "protected result body exceeds its byte budget",
            ));
        }
        if Sha256::digest(plaintext).as_slice() != binding.result_hash {
            return Err(Status::invalid_argument(
                "protected result body digest mismatch",
            ));
        }
        let mut nonce = [0u8; 12];
        rand::rng().fill_bytes(&mut nonce);
        let aad = binding.aad();
        let ciphertext = cipher
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| Status::internal("encrypt protected execution result"))?;
        Ok([nonce.as_slice(), &ciphertext].concat())
    }

    pub(crate) fn open(
        &self,
        binding: &ResultBinding<'_>,
        sealed: &[u8],
    ) -> Result<Vec<u8>, Status> {
        let cipher = self.cipher.as_ref().ok_or_else(|| {
            Status::failed_precondition("protected execution result storage is not configured")
        })?;
        if sealed.len() < SEAL_OVERHEAD || sealed.len() > MAX_PROTECTED_RESULT_BYTES + SEAL_OVERHEAD
        {
            return Err(Status::data_loss(
                "protected execution result integrity check failed",
            ));
        }
        let nonce: [u8; 12] = sealed[..12]
            .try_into()
            .map_err(|_| Status::data_loss("invalid protected execution result nonce"))?;
        let aad = binding.aad();
        let plaintext = cipher
            .decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: &sealed[12..],
                    aad: &aad,
                },
            )
            .map_err(|_| {
                Status::data_loss("protected execution result integrity verification failed")
            })?;
        if plaintext.len() != binding.byte_length
            || plaintext.len() > MAX_PROTECTED_RESULT_BYTES
            || Sha256::digest(&plaintext).as_slice() != binding.result_hash
        {
            return Err(Status::data_loss(
                "protected execution result digest verification failed",
            ));
        }
        Ok(plaintext)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_binding<'a>(
        operation_id: Uuid,
        workspace_id: Uuid,
        request_hash: &'a [u8],
        result_hash: &'a [u8],
        result_ref_hash: &'a [u8],
        byte_length: usize,
        expires_at_ms: i64,
    ) -> ResultBinding<'a> {
        ResultBinding {
            operation_id,
            workspace_id,
            owner_kind: "workload",
            owner_id: "spiffe://proompteng.ai/ns/opencode/sa/opencode",
            client_service: "opencode",
            request_hash,
            result_hash,
            result_ref_hash,
            content_type: "application/json",
            byte_length,
            expires_at_ms,
        }
    }

    #[test]
    fn sealed_results_bind_scope_retention_and_integrity() {
        let store = ResultStore::new(&[7u8; 32]).unwrap();
        let operation_id = Uuid::new_v4();
        let workspace_id = Uuid::new_v4();
        let body = br#"{"runId":"11111111-1111-4111-8111-111111111111","status":"Running"}"#;
        let request_hash = Sha256::digest(b"request").to_vec();
        let result_hash = Sha256::digest(body).to_vec();
        let (reference, ref_hash) = ResultStore::generate_reference();
        assert_eq!(
            ResultStore::validate_reference(&reference).unwrap(),
            ref_hash
        );
        assert!(ResultStore::validate_reference("not-a-valid-ref").is_err());

        let binding = sample_binding(
            operation_id,
            workspace_id,
            &request_hash,
            &result_hash,
            &ref_hash,
            body.len(),
            1_900_000_000_000,
        );
        let first = store.seal(&binding, body).unwrap();
        let second = store.seal(&binding, body).unwrap();
        assert_ne!(first, second);
        assert!(!first.windows(7).any(|window| window == b"Running"));
        assert_eq!(store.open(&binding, &first).unwrap(), body);

        // Tampering ciphertext fails closed with DataLoss.
        let mut tampered = first.clone();
        tampered[20] ^= 0xff;
        assert_eq!(
            store.open(&binding, &tampered).unwrap_err().code(),
            tonic::Code::DataLoss
        );

        // Changing any bound scope field (owner, workspace, expiry, ref) fails closed.
        let mut wrong_owner = sample_binding(
            operation_id,
            workspace_id,
            &request_hash,
            &result_hash,
            &ref_hash,
            body.len(),
            1_900_000_000_000,
        );
        wrong_owner.owner_id = "spiffe://proompteng.ai/ns/other/sa/other";
        assert_eq!(
            store.open(&wrong_owner, &first).unwrap_err().code(),
            tonic::Code::DataLoss
        );

        let wrong_expiry = sample_binding(
            operation_id,
            workspace_id,
            &request_hash,
            &result_hash,
            &ref_hash,
            body.len(),
            1_900_000_000_001,
        );
        assert_eq!(
            store.open(&wrong_expiry, &first).unwrap_err().code(),
            tonic::Code::DataLoss
        );

        // Wrong key or disabled store fails closed.
        let wrong_key = ResultStore::new(&[8u8; 32]).unwrap();
        assert_eq!(
            wrong_key.open(&binding, &first).unwrap_err().code(),
            tonic::Code::DataLoss
        );
        assert_eq!(
            ResultStore::disabled()
                .seal(&binding, body)
                .unwrap_err()
                .code(),
            tonic::Code::FailedPrecondition
        );
        assert_eq!(
            ResultStore::disabled()
                .open(&binding, &first)
                .unwrap_err()
                .code(),
            tonic::Code::FailedPrecondition
        );
    }

    #[test]
    fn key_loading_validates_format_symlinks_and_failure_injection_modes() {
        let root = std::env::temp_dir().join(format!("ofz-result-key-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();

        // 1. Unset env stays safely disabled; empty/whitespace env fails closed.
        let unset = ResultStore::from_env_value(Err(std::env::VarError::NotPresent)).unwrap();
        assert!(!unset.is_enabled());
        assert!(ResultStore::from_env_value(Ok(String::new())).is_err());
        assert!(ResultStore::from_env_value(Ok("   \n ".into())).is_err());

        // 2. Missing file and directory path fail closed.
        assert!(ResultStore::from_path(&root.join("missing.key")).is_err());
        assert!(ResultStore::from_path(&root).is_err());

        // 3. Invalid lengths (0, 31, 33 / newline-padded, 64-byte hex) and all-zero 32-byte key fail closed.
        let mut newline_padded = vec![0x42u8; 32];
        newline_padded.push(b'\n');
        let hex_encoded = b"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        for (name, bytes) in [
            ("empty.key", &[][..]),
            ("short.key", &[0x42u8; 31][..]),
            ("newline.key", &newline_padded[..]),
            ("hex.key", &hex_encoded[..]),
            ("zeros.key", &[0u8; 32][..]),
        ] {
            let file = root.join(name);
            std::fs::write(&file, bytes).unwrap();
            let err = ResultStore::from_path(&file).err().unwrap().to_string();
            assert!(!err.contains("0123456789abcdef"), "must not leak key text");
        }
        assert_eq!(
            ResultStore::new(&[0u8; 32]).err().unwrap().code(),
            tonic::Code::FailedPrecondition
        );

        // 4. Kubernetes projected Secret `..data` symlink layout loads cleanly and supports replica parity.
        let ts_dir = root.join("..2026_12_14_00_00_00.123456");
        std::fs::create_dir_all(&ts_dir).unwrap();
        let key_bytes = [0x5au8; 32];
        std::fs::write(ts_dir.join("result_key"), key_bytes).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&ts_dir, root.join("..data")).unwrap();
            std::os::unix::fs::symlink(root.join("..data/result_key"), root.join("result_key"))
                .unwrap();
        }
        #[cfg(not(unix))]
        {
            std::fs::write(root.join("result_key"), key_bytes).unwrap();
        }
        let symlink_path = root.join("result_key");
        let replica_a =
            ResultStore::from_env_value(Ok(symlink_path.to_string_lossy().into_owned())).unwrap();
        let replica_b = ResultStore::from_path(&symlink_path).unwrap();
        assert!(replica_a.is_enabled());
        assert!(replica_b.is_enabled());

        let other_key_path = root.join("other_replica.key");
        std::fs::write(&other_key_path, [0x6bu8; 32]).unwrap();
        let mismatched_replica = ResultStore::from_path(&other_key_path).unwrap();

        let operation_id = Uuid::new_v4();
        let workspace_id = Uuid::new_v4();
        let body = br#"{"status":"Succeeded","step":"ok"}"#;
        let request_hash = Sha256::digest(b"req").to_vec();
        let result_hash = Sha256::digest(body).to_vec();
        let (_, ref_hash) = ResultStore::generate_reference();
        let binding = sample_binding(
            operation_id,
            workspace_id,
            &request_hash,
            &result_hash,
            &ref_hash,
            body.len(),
            1_900_000_000_000,
        );

        let sealed = replica_a.seal(&binding, body).unwrap();
        assert_eq!(replica_b.open(&binding, &sealed).unwrap(), body);
        assert_eq!(
            mismatched_replica
                .open(&binding, &sealed)
                .unwrap_err()
                .code(),
            tonic::Code::DataLoss
        );
        assert_eq!(
            ResultStore::disabled()
                .open(&binding, &sealed)
                .unwrap_err()
                .code(),
            tonic::Code::FailedPrecondition
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
