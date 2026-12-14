use super::*;
use crate::guest::rpc::{RpcClient, proto};
use crate::metrics::{Latency, Metrics};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

const SESSION_RENEW_INTERVAL: Duration = Duration::from_secs(30);

struct TerminalTimings<'a> {
    metrics: &'a Metrics,
    attach: Option<Instant>,
    first_output: Option<Instant>,
    heartbeat: Option<Instant>,
}

impl<'a> TerminalTimings<'a> {
    fn new(metrics: &'a Metrics, now: Instant) -> Self {
        Self {
            metrics,
            attach: Some(now),
            first_output: Some(now),
            heartbeat: None,
        }
    }

    fn input(&mut self, input: &proto::TerminalInput, now: Instant) {
        if matches!(input.action, Some(proto::terminal_input::Action::Ping(_))) {
            self.heartbeat.get_or_insert(now);
        }
    }

    fn output(&mut self, output: &proto::TerminalOutput, now: Instant) {
        use proto::terminal_output::Event;
        let observation = match &output.event {
            Some(Event::Ready(_)) => self
                .attach
                .take()
                .map(|start| (Latency::TerminalAttach, start)),
            Some(Event::Output(data)) if !data.data.is_empty() => self
                .first_output
                .take()
                .map(|start| (Latency::TerminalFirstOutput, start)),
            Some(Event::Pong(_)) => self
                .heartbeat
                .take()
                .map(|start| (Latency::TerminalHeartbeat, start)),
            _ => None,
        };
        if let Some((kind, start)) = observation {
            self.metrics
                .observe_latency(kind, now.saturating_duration_since(start));
        }
    }
}

pub(super) fn attachment(id: &str, query: &[(String, String)]) -> proto::TerminalAttach {
    let value = |name: &str| {
        query
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    };
    proto::TerminalAttach {
        id: id.into(),
        reconnect_token: value("reconnect").unwrap_or_default().into(),
        since: value("since")
            .and_then(|value| value.parse().ok())
            .unwrap_or_default(),
        columns: value("cols")
            .and_then(|value| value.parse::<u16>().ok())
            .map(u32::from)
            .unwrap_or_default(),
        rows: value("rows")
            .and_then(|value| value.parse::<u16>().ok())
            .map(u32::from)
            .unwrap_or_default(),
    }
}

pub(super) async fn bridge(
    mut browser: axum::extract::ws::WebSocket,
    rpc: RpcClient,
    attach: proto::TerminalAttach,
    activity: ActivityTracker,
    claim: crate::slot::Claim,
    access: crate::authz::WorkspaceAccess,
) {
    type PendingSessionRenewal =
        std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), tonic::Status>> + Send>>;

    let mut timings = TerminalTimings::new(crate::metrics::global(), Instant::now());
    let mut last_vm_activity = None;
    let mut last_session_renewal: Option<Instant> = None;
    let mut pending_session_renewal: Option<PendingSessionRenewal> = None;
    let (sender, receiver) = mpsc::channel(1);
    if sender
        .send(proto::TerminalInput {
            action: Some(proto::terminal_input::Action::Attach(attach)),
        })
        .await
        .is_err()
    {
        return;
    }
    let mut outputs = match rpc.attach_terminal(ReceiverStream::new(receiver)).await {
        Ok(outputs) => outputs,
        Err(error) => {
            report_error(&mut browser, &error.to_string()).await;
            let _ = browser.close().await;
            return;
        }
    };
    loop {
        tokio::select! {
            result = async {
                pending_session_renewal
                    .as_mut()
                    .expect("guarded by pending_session_renewal.is_some()")
                    .await
            }, if pending_session_renewal.is_some() => {
                pending_session_renewal = None;
                match result {
                    Ok(()) => last_session_renewal = Some(Instant::now()),
                    Err(error)
                        if matches!(
                            error.code(),
                            tonic::Code::Unauthenticated | tonic::Code::PermissionDenied
                        ) =>
                    {
                        report_error(&mut browser, error.message()).await;
                        break;
                    }
                    Err(_) => {}
                }
            }
            message = browser.recv() => {
                let Some(Ok(message)) = message else { break };
                if matches!(message, AxumMessage::Close(_)) { break; }
                if let Some(input) = input(message) {
                    if input_is_human_session_activity(&input)
                        && pending_session_renewal.is_none()
                        && last_session_renewal
                            .is_none_or(|at| at.elapsed() >= SESSION_RENEW_INTERVAL)
                    {
                        let renew_access = access.clone();
                        pending_session_renewal =
                            Some(Box::pin(async move { renew_access.renew_session().await }));
                    }
                    if input_is_activity(&input)
                        && let Err(error) = activity
                            .record_stream_activity(&claim, &mut last_vm_activity)
                            .await
                        && error.code() == tonic::Code::FailedPrecondition
                    {
                        report_error(&mut browser, error.message()).await;
                        break;
                    }
                    timings.input(&input, Instant::now());
                    if sender.send(input).await.is_err() { break; }
                }
            }
            message = outputs.message() => {
                let message = match message {
                    Ok(Some(message)) => message,
                    Ok(None) => break,
                    Err(error) => {
                        report_error(&mut browser, &crate::guest::rpc::rpc_error(error).to_string()).await;
                        break;
                    }
                };
                timings.output(&message, Instant::now());
                if output_is_activity(&message)
                    && let Err(error) = activity
                        .record_stream_activity(&claim, &mut last_vm_activity)
                        .await
                    && error.code() == tonic::Code::FailedPrecondition
                {
                    report_error(&mut browser, error.message()).await;
                    break;
                }
                let Some(message) = output(message) else { break };
                if browser.send(message).await.is_err() { break; }
            }
        }
    }
    let _ = browser.close().await;
}

async fn report_error(browser: &mut axum::extract::ws::WebSocket, message: &str) {
    let value = serde_json::json!({"type": "error", "message": message});
    let _ = browser
        .send(AxumMessage::Text(value.to_string().into()))
        .await;
}

fn input_is_human_session_activity(input: &proto::TerminalInput) -> bool {
    use proto::terminal_input::Action;
    match &input.action {
        Some(Action::Input(bytes)) => !bytes.is_empty(),
        Some(Action::Signal(_) | Action::Terminate(_)) => true,
        _ => false,
    }
}

fn input_is_activity(input: &proto::TerminalInput) -> bool {
    use proto::terminal_input::Action;
    input_is_human_session_activity(input) || matches!(&input.action, Some(Action::Resize(_)))
}

fn output_is_activity(output: &proto::TerminalOutput) -> bool {
    matches!(&output.event, Some(proto::terminal_output::Event::Output(data)) if !data.data.is_empty())
}

fn input(message: AxumMessage) -> Option<proto::TerminalInput> {
    use proto::terminal_input::Action;
    let action = match message {
        AxumMessage::Binary(bytes) => Action::Input(bytes.to_vec()),
        AxumMessage::Text(text) => {
            #[derive(serde::Deserialize)]
            struct Control {
                #[serde(rename = "type")]
                kind: String,
                #[serde(default)]
                cols: u16,
                #[serde(default)]
                rows: u16,
                #[serde(default)]
                signal: String,
            }
            let control: Control = serde_json::from_str(&text).ok()?;
            match control.kind.as_str() {
                "resize" => Action::Resize(proto::TerminalResize {
                    columns: control.cols.into(),
                    rows: control.rows.into(),
                }),
                "signal" => Action::Signal(control.signal),
                "ping" => Action::Ping(proto::Empty {}),
                "terminate" => Action::Terminate(proto::Empty {}),
                _ => return None,
            }
        }
        _ => return None,
    };
    Some(proto::TerminalInput {
        action: Some(action),
    })
}

fn output(message: proto::TerminalOutput) -> Option<AxumMessage> {
    use proto::terminal_output::Event;
    let value = match message.event? {
        Event::Ready(value) => {
            serde_json::json!({"type":"ready", "sessionId":value.session_id, "token":value.token, "bufferStart":value.buffer_start, "bufferEnd":value.buffer_end})
        }
        Event::Reset(value) => {
            serde_json::json!({"type":"reset", "reason":value.reason, "bufferStart":value.buffer_start, "bufferEnd":value.buffer_end})
        }
        Event::ExitCode(value) => serde_json::json!({"type":"exit", "exitCode":value}),
        Event::Error(value) => serde_json::json!({"type":"error", "message":value}),
        Event::Pong(_) => serde_json::json!({"type":"pong"}),
        Event::Output(value) => {
            if value.data.len().saturating_add(5) > MAX_WEBSOCKET_MESSAGE {
                return None;
            }
            let mut frame = Vec::with_capacity(value.data.len() + 5);
            frame.push(1);
            frame.extend_from_slice(&value.sequence.to_be_bytes());
            frame.extend_from_slice(&value.data);
            return Some(AxumMessage::Binary(frame.into()));
        }
    };
    Some(AxumMessage::Text(value.to_string().into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn terminal_heartbeats_do_not_keep_an_idle_workspace_awake() {
        let ping = input(AxumMessage::Text(r#"{"type":"ping"}"#.into())).unwrap();
        let empty = input(AxumMessage::Binary(vec![].into())).unwrap();
        let resize = input(AxumMessage::Text(
            r#"{"type":"resize","cols":120,"rows":40}"#.into(),
        ))
        .unwrap();
        let typed = input(AxumMessage::Binary(b"ls\n".to_vec().into())).unwrap();
        let sigint = input(AxumMessage::Text(
            r#"{"type":"signal","signal":"SIGINT"}"#.into(),
        ))
        .unwrap();
        assert!(!input_is_activity(&ping));
        assert!(!input_is_human_session_activity(&ping));
        assert!(!input_is_activity(&empty));
        assert!(!input_is_human_session_activity(&empty));
        assert!(input_is_activity(&resize));
        assert!(!input_is_human_session_activity(&resize));
        assert!(input_is_activity(&typed));
        assert!(input_is_human_session_activity(&typed));
        assert!(input_is_activity(&sigint));
        assert!(input_is_human_session_activity(&sigint));
        assert!(!output_is_activity(&proto::TerminalOutput {
            event: Some(proto::terminal_output::Event::Pong(proto::Empty {}))
        }));
        assert!(!output_is_activity(&proto::TerminalOutput {
            event: Some(proto::terminal_output::Event::Ready(
                proto::TerminalReady::default()
            ))
        }));
        assert!(output_is_activity(&proto::TerminalOutput {
            event: Some(proto::terminal_output::Event::Output(proto::TerminalData {
                sequence: 1,
                data: b"hello".to_vec()
            }))
        }));
    }

    #[test]
    fn timings_measure_first_output_once_and_match_guest_pongs_to_pending_pings() {
        use proto::terminal_input::Action;
        use proto::terminal_output::Event;

        let metrics = Metrics::default();
        let start = Instant::now();
        let mut timings = TerminalTimings::new(&metrics, start);
        let ready = proto::TerminalOutput {
            event: Some(Event::Ready(proto::TerminalReady::default())),
        };
        let empty = proto::TerminalOutput {
            event: Some(Event::Output(proto::TerminalData::default())),
        };
        let output = proto::TerminalOutput {
            event: Some(Event::Output(proto::TerminalData {
                sequence: 1,
                data: vec![1],
            })),
        };
        let pong = proto::TerminalOutput {
            event: Some(Event::Pong(proto::Empty {})),
        };
        let ping = proto::TerminalInput {
            action: Some(Action::Ping(proto::Empty {})),
        };
        timings.output(&pong, start);
        timings.output(&ready, start + Duration::from_millis(10));
        timings.output(&ready, start + Duration::from_millis(20));
        timings.output(&empty, start + Duration::from_millis(30));
        timings.output(&output, start + Duration::from_millis(80));
        timings.output(&output, start + Duration::from_millis(150));
        timings.input(&ping, start + Duration::from_millis(200));
        timings.input(&ping, start + Duration::from_millis(205));
        timings.output(&pong, start + Duration::from_millis(230));
        timings.output(&pong, start + Duration::from_millis(250));
        let rendered = metrics.render();
        for (kind, sum) in [
            ("attach", "0.01"),
            ("first_output", "0.08"),
            ("heartbeat", "0.03"),
        ] {
            assert!(rendered.contains(&format!("tengri_terminal_{kind}_seconds_sum {sum}\n")));
            assert!(rendered.contains(&format!("tengri_terminal_{kind}_seconds_count 1\n")));
        }
    }

    #[test]
    fn browser_frames_preserve_bytes_sequences_and_control_fields() {
        let frame = output(proto::TerminalOutput {
            event: Some(proto::terminal_output::Event::Output(proto::TerminalData {
                sequence: 0x01020304,
                data: vec![0, 255, 128],
            })),
        })
        .unwrap();
        assert_eq!(
            frame,
            AxumMessage::Binary(vec![1, 1, 2, 3, 4, 0, 255, 128].into())
        );
        let frame = output(proto::TerminalOutput {
            event: Some(proto::terminal_output::Event::Ready(proto::TerminalReady {
                session_id: "session".into(),
                token: "reconnect".into(),
                buffer_start: 7,
                buffer_end: 42,
            })),
        })
        .unwrap();
        let AxumMessage::Text(text) = frame else {
            panic!("expected control frame")
        };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&text).unwrap(),
            serde_json::json!({
                "type":"ready", "sessionId":"session", "token":"reconnect", "bufferStart":7, "bufferEnd":42,
            })
        );
        let input = input(AxumMessage::Binary(vec![0, 255, 128].into())).unwrap();
        assert_eq!(
            input.action,
            Some(proto::terminal_input::Action::Input(vec![0, 255, 128]))
        );
        let input = super::input(AxumMessage::Text(
            r#"{"type":"resize","cols":120,"rows":40}"#.into(),
        ))
        .unwrap();
        assert_eq!(
            input.action,
            Some(proto::terminal_input::Action::Resize(
                proto::TerminalResize {
                    columns: 120,
                    rows: 40
                }
            ))
        );
        assert!(
            super::input(AxumMessage::Text(
                r#"{"type":"resize","cols":65536}"#.into()
            ))
            .is_none()
        );
    }

    #[test]
    fn reconnect_cursor_and_dimensions_keep_the_existing_query_contract() {
        let attach = attachment(
            "session",
            &[
                ("reconnect".into(), "token".into()),
                ("since".into(), "42".into()),
                ("cols".into(), "100".into()),
                ("rows".into(), "30".into()),
            ],
        );
        assert_eq!(
            (
                attach.id.as_str(),
                attach.reconnect_token.as_str(),
                attach.since,
                attach.columns,
                attach.rows
            ),
            ("session", "token", 42, 100, 30)
        );
    }
}
