//! A probe accepts one bounded HTTP/1 request, serves only fixed JSON and closes.
use super::View;
use std::{io, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Semaphore,
    time::timeout,
};

pub(super) async fn listen(listener: TcpListener, view: View) -> io::Result<()> {
    let slots = Arc::new(Semaphore::new(8));
    loop {
        let (stream, _) = listener.accept().await?;
        if let Ok(slot) = slots.clone().try_acquire_owned() {
            let view = view.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let _ = timeout(Duration::from_secs(2), respond(stream, view)).await;
            });
        }
    }
}

async fn respond(mut stream: TcpStream, view: View) -> io::Result<()> {
    let mut buf = [0; 4096];
    let mut used = 0;
    let (status, body) = loop {
        let n = stream.read(&mut buf[used..]).await?;
        if n == 0 {
            return Ok(());
        }
        used += n;
        let mut headers = [httparse::EMPTY_HEADER; 32];
        let mut request = httparse::Request::new(&mut headers);
        match request.parse(&buf[..used]) {
            Ok(httparse::Status::Partial) if used < buf.len() => continue,
            Ok(httparse::Status::Complete(len)) if len == used => {}
            _ => break ("400 Bad Request", "{}".to_string()),
        }
        if request.method != Some("GET") {
            break ("405 Method Not Allowed", "{}".to_string());
        }
        break match request.path {
            Some("/healthz") => ("200 OK", r#"{"ok":true}"#.to_string()),
            Some(path @ ("/readyz" | "/status")) => {
                let state = view.lock().unwrap_or_else(|e| e.into_inner());
                let status = if path == "/readyz" && !state.ready() {
                    "503 Service Unavailable"
                } else {
                    "200 OK"
                };
                (status, state.snapshot(super::now_ns()).to_string())
            }
            _ => ("404 Not Found", "{}".to_string()),
        };
    };
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len(),
    );
    stream.write_all(response.as_bytes()).await
}
