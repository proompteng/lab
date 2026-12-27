//! Exactly one fixed market data endpoint. Only data frames can reach the recorder.
use super::{Credentials, Fault};
use aranzal::iex_wire::IEX_URL;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Message, client::IntoClientRequest, protocol::WebSocketConfig},
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(2 << 20))
        .max_frame_size(Some(2 << 20))
        .write_buffer_size(0)
        .max_write_buffer_size(64 << 10)
}

pub(super) async fn connect(credentials: &Credentials) -> Result<Socket, Fault> {
    // This connector performs a single handshake. It has no proxy, redirect or
    // fallback route. Rustls validates the fixed DNS name using bundled roots.
    if IEX_URL != "wss://stream.data.alpaca.markets/v2/iex" {
        return Err(Fault::Protocol);
    }
    let mut request = IEX_URL.into_client_request().map_err(|_| Fault::Protocol)?;
    request
        .headers_mut()
        .insert("Content-Type", "application/json".parse().unwrap());
    let (mut ws, _) = timeout(
        Duration::from_secs(10),
        connect_async_with_config(request, Some(config()), true),
    )
    .await
    .map_err(|_| Fault::Connect)?
    .map_err(|_| Fault::Connect)?;
    timeout(Duration::from_secs(8), authenticate(&mut ws, credentials))
        .await
        .map_err(|_| Fault::AuthTimeout)??;
    Ok(ws)
}

#[derive(Serialize)]
struct Auth<'a> {
    action: &'static str,
    key: &'a str,
    secret: &'a str,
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

pub(super) async fn authenticate<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
    credentials: &Credentials,
) -> Result<(), Fault> {
    control(&receive(ws).await?.into_data(), "connected")?;
    let payload = serde_json::to_string(&Auth {
        action: "auth",
        key: &credentials.key,
        secret: &credentials.secret,
    })
    .map_err(|_| Fault::Protocol)?;
    ws.send(Message::Text(payload.into()))
        .await
        .map_err(|_| Fault::Disconnected)?;
    control(&receive(ws).await?.into_data(), "authenticated")
}

pub(super) async fn receive<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<Message, Fault> {
    loop {
        match ws.next().await {
            Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => return Ok(message),
            // Tungstenite queues the matching Pong on read.
            Some(Ok(Message::Ping(_))) => ws.flush().await.map_err(|_| Fault::Disconnected)?,
            Some(Ok(Message::Pong(_))) => {}
            _ => return Err(Fault::Disconnected),
        }
    }
}
