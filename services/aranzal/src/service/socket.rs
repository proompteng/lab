//! Exactly one fixed market data endpoint. Only data frames can reach the recorder.
use super::Fault;
use aranzal::iex_wire::IEX_RELAY_URL;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{
        Error, Message, client::IntoClientRequest, error::ProtocolError, protocol::WebSocketConfig,
    },
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(2 << 20))
        .max_frame_size(Some(2 << 20))
        .write_buffer_size(0)
        .max_write_buffer_size(64 << 10)
}

// The relay sends a confirmed upstream subscription first. This transport
// never receives credentials and cannot send market-data commands.
pub(super) async fn connect() -> Result<Socket, Fault> {
    let request = IEX_RELAY_URL
        .into_client_request()
        .map_err(|_| Fault::Protocol)?;
    let (ws, _) = timeout(
        Duration::from_secs(10),
        connect_async_with_config(request, Some(config()), true),
    )
    .await
    .map_err(|_| Fault::Connect)?
    .map_err(|_| Fault::Connect)?;
    Ok(ws)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Control<'a> {
    #[serde(rename = "T")]
    kind: &'a str,
    msg: &'a str,
    code: Option<u16>,
}

fn control(raw: &[u8], expected: &str) -> Result<(), Fault> {
    if !raw
        .iter()
        .copied()
        .filter(|c| !c.is_ascii_whitespace())
        .take(2)
        .eq(*b"[{")
    {
        return Err(Fault::Protocol);
    }
    let [reply]: [Control<'_>; 1] = serde_json::from_slice(raw).map_err(|_| Fault::Protocol)?;
    match (reply.kind, reply.code) {
        ("success", None) if reply.msg == expected => Ok(()),
        ("error", Some(code)) => Err(Fault::Provider(code)),
        _ => Err(Fault::Protocol),
    }
}

pub(super) fn reported(raw: &[u8], otherwise: Fault) -> Fault {
    match control(raw, "") {
        Err(Fault::Provider(code)) => Fault::Provider(code),
        _ => otherwise,
    }
}

pub(super) fn receive_error(error: Error) -> Fault {
    match error {
        Error::ConnectionClosed
        | Error::AlreadyClosed
        | Error::Io(_)
        | Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => Fault::Disconnected,
        _ => Fault::Protocol,
    }
}

pub(super) async fn receive<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<Message, Fault> {
    loop {
        match ws.next().await {
            Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => return Ok(message),
            // Tungstenite queues the matching Pong on read.
            Some(Ok(Message::Ping(_))) => ws.flush().await.map_err(receive_error)?,
            Some(Ok(Message::Pong(_))) => {}
            Some(Ok(Message::Close(_))) | None => return Err(Fault::Disconnected),
            Some(Ok(Message::Frame(_))) => return Err(Fault::Protocol),
            Some(Err(err)) => return Err(receive_error(err)),
        }
    }
}
