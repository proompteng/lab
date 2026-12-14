use super::authorization::GuestRequestIssuer;
use futures::StreamExt;
use prost::Message;
use tonic::{Request, Status, metadata::MetadataValue, transport::Channel};

use super::*;

#[cfg(test)]
pub(crate) mod test_server;
#[cfg(test)]
mod tests;

pub(crate) mod proto {
    tonic::include_proto!("proompteng.runtime.guest.v1");
}

type Client = proto::nanoagent_service_client::NanoagentServiceClient<Channel>;

#[derive(Clone)]
pub struct RpcClient {
    client: Client,
    authorization: MetadataValue<tonic::metadata::Ascii>,
    issuer: GuestRequestIssuer,
}

impl RpcClient {
    pub(crate) fn claim(&self) -> &crate::slot::Claim {
        self.issuer.claim()
    }

    pub(crate) async fn preview_headers(
        &self,
        method: &http::Method,
        target: &str,
        body: &[u8],
    ) -> Result<http::HeaderMap, Status> {
        let (proof, fence) = self
            .issuer
            .sign(&format!("HTTP {method}"), target, body)
            .await?;
        self.issuer.recheck(fence).await?;
        let mut headers = http::HeaderMap::new();
        let claim = self.issuer.claim();
        for (name, value) in [
            (
                crate::slot::supervisor::CLAIM_UID_HEADER,
                claim.microvm_uid.clone(),
            ),
            (
                crate::slot::supervisor::CLAIM_EPOCH_HEADER,
                claim.epoch.to_string(),
            ),
            (
                crate::slot::supervisor::RUNTIME_EPOCH_HEADER,
                claim.runtime_epoch.clone(),
            ),
        ] {
            headers.insert(
                name,
                value
                    .parse()
                    .map_err(|_| Status::internal("encode guest preview binding"))?,
            );
        }
        headers.insert(
            tengri::guest_authorization::CONTEXT_HEADER,
            proof
                .context
                .parse()
                .map_err(|_| Status::internal("encode guest HTTP context"))?,
        );
        headers.insert(
            tengri::guest_authorization::SIGNATURE_HEADER,
            proof
                .signature
                .parse()
                .map_err(|_| Status::internal("encode guest HTTP signature"))?,
        );
        Ok(headers)
    }

    pub(super) fn new(
        channel: Channel,
        token: &str,
        issuer: GuestRequestIssuer,
    ) -> Result<Self, GuestError> {
        let authorization =
            MetadataValue::try_from(format!("Bearer {token}")).map_err(|_| GuestError::Api {
                status: StatusCode::UNAUTHORIZED,
                message: "Invalid Nanoagent credentials".into(),
            })?;
        Ok(Self {
            client: Client::new(channel)
                .max_decoding_message_size(MAX_GUEST_JSON_BYTES)
                .max_encoding_message_size(MAX_GUEST_JSON_BYTES),
            authorization,
            issuer,
        })
    }

    #[cfg(test)]
    pub fn fixture(address: &str, token: &str) -> Result<Self, GuestError> {
        Self::new(
            Channel::from_shared(address.to_owned())
                .map_err(anyhow::Error::from)?
                .connect_timeout(GUEST_CONNECT_TIMEOUT)
                .connect_lazy(),
            token,
            super::authorization::GuestAuthorization::fixture_issuer(),
        )
    }

    #[cfg(all(test, target_os = "linux"))]
    pub(crate) fn fixture_for_runtime(
        channel: Channel,
        token: &str,
        claim: crate::slot::Claim,
        pod_uid: String,
        database: std::sync::Arc<crate::control::Database>,
    ) -> Result<Self, GuestError> {
        Self::new(
            channel,
            token,
            super::authorization::GuestAuthorization::fixture_for_runtime(claim, pod_uid, database),
        )
    }

    async fn request<T: Message>(
        &self,
        operation: &str,
        target: &str,
        value: T,
        timeout: Option<Duration>,
    ) -> Result<(Request<T>, crate::control::Fence), Status> {
        let method = format!("/proompteng.runtime.guest.v1.NanoagentService/{operation}");
        let (proof, fence) = self
            .issuer
            .sign(&method, target, &value.encode_to_vec())
            .await?;
        let mut request = Request::new(value);
        crate::telemetry::inject(&mut request);
        request
            .metadata_mut()
            .insert("authorization", self.authorization.clone());
        let claim = self.issuer.claim();
        for (key, value) in [
            (
                crate::slot::supervisor::CLAIM_UID_HEADER,
                claim.microvm_uid.clone(),
            ),
            (
                crate::slot::supervisor::CLAIM_EPOCH_HEADER,
                claim.epoch.to_string(),
            ),
            (
                crate::slot::supervisor::RUNTIME_EPOCH_HEADER,
                claim.runtime_epoch.clone(),
            ),
            (tengri::guest_authorization::CONTEXT_HEADER, proof.context),
            (
                tengri::guest_authorization::SIGNATURE_HEADER,
                proof.signature,
            ),
        ] {
            request.metadata_mut().insert(
                key,
                value
                    .parse()
                    .map_err(|_| Status::internal("invalid guest authorization metadata"))?,
            );
        }
        if let Some(timeout) = timeout {
            request.set_timeout(timeout);
        }
        Ok((request, fence))
    }

    async fn call<T: Message, Output, Pending>(
        &self,
        operation: &str,
        target: &str,
        value: T,
        timeout: Option<Duration>,
        invoke: impl FnOnce(Client, Request<T>) -> Pending,
    ) -> Result<tonic::Response<Output>, Status>
    where
        Pending: std::future::Future<Output = Result<tonic::Response<Output>, Status>>,
    {
        let (request, fence) = self.request(operation, target, value, timeout).await?;
        self.call_request(request, fence, invoke).await
    }

    async fn call_request<T, Output, Pending>(
        &self,
        request: Request<T>,
        fence: crate::control::Fence,
        invoke: impl FnOnce(Client, Request<T>) -> Pending,
    ) -> Result<tonic::Response<Output>, Status>
    where
        Pending: std::future::Future<Output = Result<tonic::Response<Output>, Status>>,
    {
        let pending = invoke(self.client.clone(), request);
        tokio::pin!(pending);
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        interval.tick().await;
        let response = loop {
            tokio::select! { biased;
                _ = interval.tick() => self.issuer.recheck(fence).await?,
                result = &mut pending => break result?,
            }
        };
        self.issuer.recheck(fence).await?;
        Ok(response)
    }

    pub async fn codex_activity(&self) -> Result<proto::CodexActivity, GuestError> {
        let info = self
            .call(
                "GetInfo",
                "",
                proto::Empty {},
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.get_info(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        info.codex_activity.ok_or_else(|| GuestError::Api {
            status: StatusCode::SERVICE_UNAVAILABLE,
            message: "Agent work state cannot be confirmed; automatic sleep deferred".into(),
        })
    }

    pub async fn verify_identity(&self, pod_uid: &str) -> Result<(), GuestError> {
        let info = self.call("GetInfo", "", proto::Empty {}, Some(GUEST_UNARY_TIMEOUT), |mut client, request| async move { client.get_info(request).await })
            .await
            .map_err(|error| {
                if error.code() == tonic::Code::Unimplemented {
                    GuestError::Api { status: StatusCode::SERVICE_UNAVAILABLE, message: "Nanoagent requires gRPC. Sleep and resume the agent to use the current guest image.".into() }
                } else { rpc_error(error) }
            })?
            .into_inner();
        if info.microvm_id != pod_uid {
            return Err(GuestError::Api {
                status: StatusCode::BAD_GATEWAY,
                message: "Nanoagent identity does not match the current guest Pod".into(),
            });
        }
        if info.protocol_version != tengri::GUEST_API_PROTOCOL_VERSION {
            return Err(GuestError::IncompatibleProtocol {
                actual: info.protocol_version,
                required: tengri::GUEST_API_PROTOCOL_VERSION,
            });
        }
        Ok(())
    }

    pub async fn open_editor(&self) -> Result<(), GuestError> {
        let result = self
            .call(
                "OpenEditor",
                "",
                proto::Empty {},
                Some(Duration::from_secs(300)),
                |mut client, request| async move { client.open_editor(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        if result.port != u32::from(EDITOR_PORT) {
            return Err(GuestError::Api {
                status: StatusCode::BAD_GATEWAY,
                message: "Nanoagent returned an unexpected editor port".into(),
            });
        }
        Ok(())
    }
    pub async fn open_browser(&self) -> Result<(), GuestError> {
        let result = self
            .call(
                "OpenBrowser",
                "",
                proto::Empty {},
                Some(Duration::from_secs(300)),
                |mut client, request| async move { client.open_browser(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        if result.port != u32::from(BROWSER_PORT) {
            return Err(GuestError::Api {
                status: StatusCode::BAD_GATEWAY,
                message: "Nanoagent returned an unexpected browser port".into(),
            });
        }
        Ok(())
    }
    pub async fn stat_file(&self, path: &str) -> Result<FileEntry, GuestError> {
        Ok(self
            .call(
                "StatFile",
                path,
                proto::Path { path: path.into() },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.stat_file(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner()
            .into())
    }
    pub async fn list_files(&self, path: &str) -> Result<FileList, GuestError> {
        let result = self
            .call(
                "ListFiles",
                path,
                proto::Path { path: path.into() },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.list_files(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        Ok(FileList {
            path: result.path,
            entries: result.entries.into_iter().map(Into::into).collect(),
        })
    }
    pub async fn read_file(&self, path: &str) -> Result<FileContent, GuestError> {
        let result = self.read_bytes(path, None).await?;
        if result.download.is_some() {
            return Err(GuestError::FileRevisionMismatch);
        }
        Ok(FileContent {
            path: path.into(),
            content: result.content,
            content_type: result.content_type,
            revision: result.revision,
        })
    }

    pub(crate) async fn download(
        &self,
        path: &str,
        range: proto::DownloadRange,
    ) -> Result<proto::FileContent, GuestError> {
        let result = self.read_bytes(path, Some(range.clone())).await?;
        let info = result.download.as_ref().ok_or_else(|| GuestError::Api {
            status: StatusCode::CONFLICT,
            message: "Resume the workspace with the latest guest to download large files.".into(),
        })?;
        if info.offset != range.offset
            || !is_file_revision(&info.version)
            || (!range.version.is_empty() && range.version != info.version)
            || info
                .size
                .checked_sub(info.offset)
                .map(|remaining| remaining.min(u64::from(range.length)))
                != Some(result.content.len() as u64)
            || (info.size != 0 && result.content.is_empty())
        {
            return Err(GuestError::FileRevisionMismatch);
        }
        Ok(result)
    }

    async fn read_bytes(
        &self,
        path: &str,
        download: Option<proto::DownloadRange>,
    ) -> Result<proto::FileContent, GuestError> {
        let result = self
            .call(
                "ReadFile",
                path,
                proto::FileRead {
                    path: path.into(),
                    download,
                },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.read_file(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        if result.content.len() > MAX_GUEST_FILE_BYTES {
            return Err(GuestError::ResponseTooLarge(MAX_GUEST_FILE_BYTES));
        }
        validate_revision_content(&result.revision, &result.content)?;
        Ok(result)
    }

    pub async fn write_file(
        &self,
        path: &str,
        content: &[u8],
        expected_revision: &str,
    ) -> Result<WriteResult, GuestError> {
        validate_expected_revision(expected_revision)?;
        if content.len() > MAX_GUEST_FILE_BYTES {
            return Err(GuestError::ResponseTooLarge(MAX_GUEST_FILE_BYTES));
        }
        let result = self
            .call(
                "WriteFile",
                path,
                proto::FileWrite {
                    path: path.into(),
                    content: content.into(),
                    expected_revision: expected_revision.into(),
                },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.write_file(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        validate_revision_content(&result.revision, content)?;
        Ok(WriteResult {
            path: result.path,
            size: result.size,
            revision: result.revision,
        })
    }
    pub async fn create_directory(&self, path: &str) -> Result<FileEntry, GuestError> {
        Ok(self
            .call(
                "CreateDirectory",
                path,
                proto::Path { path: path.into() },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.create_directory(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner()
            .into())
    }
    pub async fn move_file(
        &self,
        source_path: &str,
        destination_path: &str,
    ) -> Result<FileEntry, GuestError> {
        Ok(self
            .call(
                "MoveFile",
                source_path,
                proto::FileMove {
                    source_path: source_path.into(),
                    destination_path: destination_path.into(),
                },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.move_file(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner()
            .into())
    }
    pub async fn delete_file(&self, path: &str, recursive: bool) -> Result<(), GuestError> {
        self.call(
            "DeleteFile",
            path,
            proto::FileDelete {
                path: path.into(),
                recursive,
            },
            Some(GUEST_UNARY_TIMEOUT),
            |mut client, request| async move { client.delete_file(request).await },
        )
        .await
        .map_err(rpc_error)?;
        Ok(())
    }
    pub async fn search_files(
        &self,
        query: &str,
        path: &str,
        limit: u32,
    ) -> Result<FileSearchResult, GuestError> {
        let result = self
            .call(
                "SearchFiles",
                path,
                proto::FileSearch {
                    query: query.into(),
                    path: path.into(),
                    limit,
                },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.search_files(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        Ok(FileSearchResult {
            entries: result.entries.into_iter().map(Into::into).collect(),
            truncated: result.truncated,
        })
    }
    pub async fn watch_files(
        &self,
        path: &str,
        after: Option<u64>,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<FileEvent, GuestError>> + Send>>, GuestError> {
        let mut stream = self
            .call(
                "WatchFiles",
                path,
                proto::FileWatch {
                    path: path.into(),
                    after,
                },
                None,
                |mut client, request| async move { client.watch_files(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        Ok(Box::pin(async_stream::try_stream! {
            while let Some(event) = stream.message().await.map_err(rpc_error)? {
                yield FileEvent {
                    sequence: event.sequence,
                    kind: event.kind,
                    path: event.path,
                    previous_path: event.previous_path,
                    entry: event.entry.map(Into::into),
                };
            }
        }))
    }
    pub async fn create_terminal(
        &self,
        creation_id: &str,
        cwd: &str,
        columns: u32,
        rows: u32,
    ) -> Result<TerminalCreation, GuestError> {
        let result = self
            .call(
                "CreateTerminal",
                "",
                proto::TerminalCreate {
                    creation_id: creation_id.into(),
                    cwd: cwd.into(),
                    columns,
                    rows,
                },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.create_terminal(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        let session: TerminalSession = result
            .session
            .ok_or_else(|| GuestError::Api {
                status: StatusCode::BAD_GATEWAY,
                message: "Nanoagent omitted the terminal session".into(),
            })?
            .into();
        if session.creation_id != creation_id {
            return Err(GuestError::TerminalCreationIdentityMismatch {
                expected: creation_id.into(),
                actual: session.creation_id,
                created_terminal_id: result.created.then_some(session.id),
            });
        }
        Ok(TerminalCreation {
            session,
            created: result.created,
        })
    }
    pub async fn list_terminals(&self) -> Result<Vec<TerminalSession>, GuestError> {
        Ok(self
            .call(
                "ListTerminals",
                "",
                proto::Empty {},
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.list_terminals(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner()
            .sessions
            .into_iter()
            .map(Into::into)
            .collect())
    }
    pub async fn terminate_terminal(&self, id: &str) -> Result<(), GuestError> {
        self.call(
            "TerminateTerminal",
            id,
            proto::TerminalId { id: id.into() },
            Some(GUEST_UNARY_TIMEOUT),
            |mut client, request| async move { client.terminate_terminal(request).await },
        )
        .await
        .map_err(rpc_error)?;
        Ok(())
    }
    pub(crate) async fn codex_call(
        &self,
        method: &str,
        params: Value,
    ) -> Result<CodexCallResponse, GuestError> {
        let result = self
            .call(
                "CodexCall",
                "",
                proto::CodexRequest {
                    method: method.into(),
                    params_json: serde_json::to_vec(&params)?,
                },
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.codex_call(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        Ok(CodexCallResponse {
            result: serde_json::from_slice(&result.result_json)?,
            event_sequence: result.event_sequence,
        })
    }
    pub async fn codex_login(&self) -> Result<CodexLoginSnapshot, GuestError> {
        let result = self
            .call(
                "CodexLogin",
                "",
                proto::Empty {},
                Some(GUEST_UNARY_TIMEOUT),
                |mut client, request| async move { client.codex_login(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        Ok(CodexLoginSnapshot {
            active: result.active,
            result: if result.result_json.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&result.result_json)?
            },
            started_at: result.started_at,
        })
    }
    pub async fn watch_codex_events(
        &self,
        after: u64,
    ) -> Result<Pin<Box<dyn Stream<Item = Result<CodexEvent, GuestError>> + Send>>, GuestError>
    {
        let mut stream = self
            .call(
                "WatchCodexEvents",
                "",
                proto::CodexWatch { after },
                None,
                |mut client, request| async move { client.watch_codex_events(request).await },
            )
            .await
            .map_err(rpc_error)?
            .into_inner();
        Ok(Box::pin(async_stream::try_stream! {
            while let Some(event) = stream.message().await.map_err(rpc_error)? {
                if event.raw_json.len() > MAX_GUEST_STREAM_LINE_BYTES {
                    Err(GuestError::ResponseTooLarge(MAX_GUEST_STREAM_LINE_BYTES))?;
                }
                yield CodexEvent {
                    sequence: event.sequence,
                    method: event.method,
                    approval_id: event.approval_id,
                    raw: serde_json::from_slice(&event.raw_json)?,
                };
            }
        }))
    }
    pub async fn attach_terminal(
        &self,
        mut inputs: tokio_stream::wrappers::ReceiverStream<proto::TerminalInput>,
    ) -> Result<tonic::Streaming<proto::TerminalOutput>, GuestError> {
        let first = inputs.next().await.ok_or_else(|| {
            rpc_error(Status::invalid_argument(
                "terminal requires an opening frame",
            ))
        })?;
        let target = match &first.action {
            Some(proto::terminal_input::Action::Attach(attach)) => attach.id.clone(),
            _ => {
                return Err(rpc_error(Status::invalid_argument(
                    "terminal requires an attachment first",
                )));
            }
        };
        let (request, fence) = self
            .request("AttachTerminal", &target, first, None)
            .await
            .map_err(rpc_error)?;
        let request = request.map(|first| tokio_stream::once(first).chain(inputs));
        Ok(self
            .call_request(request, fence, |mut client, request| async move {
                client.attach_terminal(request).await
            })
            .await
            .map_err(rpc_error)?
            .into_inner())
    }
}

fn validate_revision_content(revision: &str, content: &[u8]) -> Result<(), GuestError> {
    if revision.is_empty() {
        return Err(GuestError::MissingFileRevision);
    }
    if !is_file_revision(revision) {
        return Err(GuestError::InvalidFileRevision);
    }
    if revision_for_content(content) != revision {
        return Err(GuestError::FileRevisionMismatch);
    }
    Ok(())
}

impl From<proto::FileEntry> for FileEntry {
    fn from(value: proto::FileEntry) -> Self {
        Self {
            name: value.name,
            path: value.path,
            directory: value.directory,
            size: value.size,
            modified_at: value.modified_at,
        }
    }
}
impl From<proto::TerminalSession> for TerminalSession {
    fn from(value: proto::TerminalSession) -> Self {
        Self {
            id: value.id,
            creation_id: value.creation_id,
            cwd: value.cwd,
            created_at: value.created_at,
            last_activity_at: value.last_activity_at,
            attached: value.attached,
        }
    }
}

#[derive(prost::Message)]
struct RpcDetails {
    #[prost(message, repeated, tag = "3")]
    details: Vec<RpcDetail>,
}
#[derive(prost::Message)]
struct RpcDetail {
    #[prost(string, tag = "1")]
    type_url: String,
    #[prost(bytes = "vec", tag = "2")]
    value: Vec<u8>,
}

pub(crate) fn rpc_error(error: Status) -> GuestError {
    let mut status = match error.code() {
        tonic::Code::InvalidArgument => StatusCode::BAD_REQUEST,
        tonic::Code::Unauthenticated => StatusCode::UNAUTHORIZED,
        tonic::Code::PermissionDenied => StatusCode::FORBIDDEN,
        tonic::Code::NotFound => StatusCode::NOT_FOUND,
        tonic::Code::AlreadyExists | tonic::Code::Aborted | tonic::Code::FailedPrecondition => {
            StatusCode::CONFLICT
        }
        tonic::Code::ResourceExhausted => StatusCode::TOO_MANY_REQUESTS,
        tonic::Code::Unavailable | tonic::Code::DeadlineExceeded | tonic::Code::Cancelled => {
            StatusCode::SERVICE_UNAVAILABLE
        }
        _ => StatusCode::BAD_GATEWAY,
    };
    let mut message = error.message().to_owned();
    if let Ok(details) = RpcDetails::decode(error.details()) {
        for detail in details.details {
            if detail.type_url == "type.googleapis.com/proompteng.runtime.guest.v1.OperationFailure"
                && let Ok(failure) = proto::OperationFailure::decode(detail.value.as_slice())
            {
                if failure.codex_operation_rejected && error.code() == tonic::Code::InvalidArgument
                {
                    return GuestError::CodexOperationRejected;
                }
                if failure.resource_too_large {
                    status = StatusCode::PAYLOAD_TOO_LARGE;
                }
                if !failure.current_revision.is_empty() {
                    message = serde_json::json!({"error": message, "currentRevision": failure.current_revision}).to_string();
                }
            }
        }
    }
    GuestError::Api { status, message }
}
