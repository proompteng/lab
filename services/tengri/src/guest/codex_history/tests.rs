use futures::TryStreamExt;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

use crate::guest::rpc::{
    proto,
    test_server::{TestServer, TestService},
};
use reqwest::StatusCode;

use super::*;

struct Fixture {
    client: GuestClient,
    requests: Arc<Mutex<Vec<Value>>>,
    _server: TestServer,
}

async fn fixture(replies: Vec<(StatusCode, Value)>) -> Fixture {
    let replies = Arc::new(Mutex::new(VecDeque::from(replies)));
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let server = TestServer::start(TestService {
        codex_call: Some(Arc::new(move |request| {
            let request = request.into_inner();
            recorded.lock().unwrap().push(json!({"method": request.method, "params": serde_json::from_slice::<Value>(&request.params_json).unwrap()}));
            let (status, reply) = replies.lock().unwrap().pop_front().expect("unexpected Codex call");
            if status != StatusCode::OK {
                return Err(if status == StatusCode::NOT_FOUND { tonic::Status::not_found(reply.to_string()) } else { tonic::Status::unavailable(reply.to_string()) });
            }
            Ok(proto::CodexResult { result_json: serde_json::to_vec(&reply["result"]).unwrap(), event_sequence: reply["eventSequence"].as_u64().unwrap() })
        })), ..Default::default()
    }).await;
    Fixture {
        client: server.guest.clone(),
        requests,
        _server: server,
    }
}

fn reply(sequence: u64, result: Value) -> (StatusCode, Value) {
    (
        StatusCode::OK,
        json!({"eventSequence": sequence, "result": result}),
    )
}

fn resumed(mode: &str) -> Value {
    json!({"thread": {"id": "thread-one", "historyMode": mode, "turns": []}, "model": "fixture-model"})
}

fn page(data: Value, cursor: Value) -> Value {
    json!({"data": data, "nextCursor": cursor})
}

fn item(turn: &str, id: &str, text: &str) -> Value {
    json!({"turnId": turn, "item": {"id": id, "type": "agentMessage", "text": text}})
}

fn turn(id: &str, status: &str) -> Value {
    json!({"id": id, "items": [], "itemsView": "notLoaded", "status": status, "error": null})
}

fn selected_image() -> Option<CodexImageItem> {
    Some(CodexImageItem {
        turn_id: "turn-1".into(),
        item_id: "photo".into(),
    })
}

#[tokio::test]
async fn a_generated_image_only_reads_its_neighbor_and_its_own_item() {
    let photo = json!({"turnId":"turn-1","item":{"id":"photo","type":"imageGeneration","status":"completed","result":"image-bytes"}});
    for previous in [json!([]), json!([item("turn-1", "before", "unrelated")])] {
        let fixture = fixture(vec![
            reply(1, resumed("paginated")),
            reply(2, page(previous.clone(), Value::Null)),
            reply(3, page(json!([photo]), json!("later"))),
            reply(4, page(json!([turn("turn-1", "inProgress")]), Value::Null)),
        ])
        .await;
        let pages = fixture
            .client
            .read_codex_thread("thread-one", "", selected_image())
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        assert_eq!(pages[1].snapshot.result["data"], json!([photo]));
        assert_eq!(pages[1].snapshot.result["olderCursor"], Value::Null);
        let requests = fixture.requests.lock().unwrap();
        assert_eq!(requests.len(), 4);
        let anchor = if previous == json!([]) {
            Value::Null
        } else {
            json!({"type":"item","itemId":"before"})
        };
        for (idx, direction, cursor) in [
            (1, "desc", json!({"type":"item","itemId":"photo"})),
            (2, "asc", anchor),
        ] {
            assert_eq!(
                requests[idx],
                json!({"method":"thread/items/list","params":{
                    "threadId":"thread-one","turnId":"turn-1","limit":1,"sortDirection":direction,"cursor":cursor
                }})
            );
        }
    }
}

#[tokio::test]
async fn targeted_history_rejects_changed_missing_or_unrelated_images() {
    for data in [
        json!([]),
        json!([item("turn-1", "photo", "not an image")]),
        json!([{"turnId":"other","item":{"type":"imageGeneration","id":"photo","status":"completed"}}]),
        json!([{"turnId":"turn-1","item":{"type":"imageGeneration","id":"other","status":"completed"}}]),
        json!([{"turnId":"turn-1","item":{"type":"imageGeneration","id":"photo","status":"in_progress"}}]),
    ] {
        let fixture = fixture(vec![
            reply(1, resumed("paginated")),
            reply(2, page(json!([]), Value::Null)),
            reply(3, page(data, Value::Null)),
        ])
        .await;
        let pages = fixture
            .client
            .read_codex_thread("thread-one", "", selected_image())
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await;
        assert!(matches!(pages, Err(GuestError::InvalidCodexHistory(_))));
    }
}

#[tokio::test]
async fn newest_items_open_without_fetching_the_older_cursor_and_keep_their_sequence() {
    let fixture = fixture(vec![
        reply(10, resumed("paginated")),
        reply(
            20,
            page(
                json!([
                    item("turn-two", "third", "Latest"),
                    item("turn-two", "second", "Earlier"),
                    item("turn-one", "first", "Oldest in window")
                ]),
                json!("items-2"),
            ),
        ),
        reply(
            32,
            page(json!([turn("turn-one", "completed")]), json!("turns-2")),
        ),
        reply(
            34,
            page(
                json!([
                    turn("turn-two", "inProgress"),
                    turn("turn-three", "inProgress")
                ]),
                Value::Null,
            ),
        ),
    ])
    .await;
    let pages = fixture
        .client
        .read_codex_thread("thread-one", "", None)
        .await
        .unwrap()
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
    assert_eq!(pages.len(), 4);
    assert_eq!(pages[0].part, CodexHistoryPart::Thread);
    assert_eq!(pages[0].snapshot.event_sequence, 10);
    assert_eq!(pages[0].snapshot.result["model"], "fixture-model");
    assert_eq!(pages[1].part, CodexHistoryPart::Items);
    assert_eq!(pages[1].snapshot.event_sequence, 20);
    assert_eq!(pages[1].snapshot.result["data"][0]["item"]["id"], "first");
    assert_eq!(pages[1].snapshot.result["data"][1]["item"]["id"], "second");
    assert_eq!(pages[1].snapshot.result["data"][2]["item"]["id"], "third");
    assert_eq!(pages[1].snapshot.result["olderCursor"], "items-2");
    assert_eq!(pages[1].snapshot.result["nextCursor"], Value::Null);
    assert_eq!(pages[3].part, CodexHistoryPart::Turns);
    assert_eq!(pages[3].snapshot.result["data"][1]["items"], json!([]));
    assert_eq!(pages[3].snapshot.result["data"][1]["status"], "inProgress");
    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
    assert_eq!(
        requests[0],
        json!({"method":"thread/read", "params": {"threadId":"thread-one", "includeTurns":false}})
    );
    assert_eq!(
        requests[1],
        json!({"method":"thread/items/list", "params": {
            "threadId":"thread-one","cursor":null,"limit":100,"sortDirection":"desc"
        }})
    );
    assert_eq!(
        requests[2],
        json!({"method":"thread/turns/list", "params": {
            "threadId":"thread-one","cursor":null,"limit":100,"sortDirection":"asc","itemsView":"notLoaded"
        }})
    );
    assert_eq!(requests[3]["params"]["cursor"], "turns-2");
}

#[tokio::test]
async fn legacy_threads_keep_the_atomic_full_snapshot_contract() {
    let mut legacy = resumed("legacy");
    legacy["thread"]["turns"] = json!([{"id":"legacy-turn", "status":"completed", "items":[
        {"id":"reconstructed-item", "type":"agentMessage", "text":"Persisted history"}
    ]}]);
    let fixture = fixture(vec![
        reply(10, resumed("legacy")),
        reply(20, legacy.clone()),
    ])
    .await;
    let mut history = fixture
        .client
        .read_codex_thread("thread-one", "", None)
        .await
        .unwrap();
    let page = history.next().await.unwrap().unwrap();
    assert_eq!(page.part, CodexHistoryPart::Thread);
    assert_eq!(page.snapshot.result, legacy);
    assert_eq!(page.snapshot.event_sequence, 20);
    assert!(history.next().await.is_none());
    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0],
        json!({"method":"thread/read", "params": {"threadId":"thread-one", "includeTurns":false}})
    );
    assert_eq!(
        requests[1],
        json!({"method":"thread/read", "params": {"threadId":"thread-one", "includeTurns":true}})
    );
}

#[tokio::test]
async fn rejects_broken_page_contracts_without_returning_partial_history() {
    for pages in [
        vec![reply(20, json!({"data":[]}))],
        vec![reply(20, page(json!([]), json!(42)))],
        vec![
            reply(20, page(json!([]), Value::Null)),
            reply(21, page(json!([]), json!("again"))),
            reply(22, page(json!([]), json!("again"))),
        ],
        vec![
            reply(20, page(json!([]), Value::Null)),
            reply(19, page(json!([]), Value::Null)),
        ],
        vec![reply(
            20,
            page(
                json!([item("one", "duplicate", "a"), item("one", "duplicate", "b")]),
                Value::Null,
            ),
        )],
        vec![
            reply(
                20,
                page(json!([item("missing-turn", "one", "orphan")]), Value::Null),
            ),
            reply(21, page(json!([]), Value::Null)),
        ],
        vec![
            reply(20, page(json!([]), Value::Null)),
            reply(21, page(json!([turn("one", "unknown")]), Value::Null)),
        ],
        vec![
            reply(20, page(json!([]), Value::Null)),
            reply(
                21,
                page(
                    json!([turn("one", "completed"), turn("one", "completed")]),
                    Value::Null,
                ),
            ),
        ],
    ] {
        let mut replies = vec![reply(10, resumed("paginated"))];
        replies.extend(pages);
        let fixture = fixture(replies).await;
        assert!(
            fixture
                .client
                .read_codex_thread("thread-one", "", None)
                .await
                .unwrap()
                .try_collect::<Vec<_>>()
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn propagates_upstream_failure_and_does_not_fall_back_to_deprecated_hydration() {
    let fixture = fixture(vec![
        reply(10, resumed("paginated")),
        (
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"error":"history storage unavailable"}),
        ),
    ])
    .await;
    assert!(matches!(
        fixture
            .client
            .read_codex_thread("thread-one", "", None)
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await,
        Err(GuestError::Api {
            status: StatusCode::SERVICE_UNAVAILABLE,
            ..
        })
    ));
    assert_eq!(fixture.requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn restores_history_larger_than_one_message_in_separate_windows() {
    let text = "x".repeat(MAX_GUEST_JSON_BYTES / 2 + 1);
    let fixture = fixture(vec![
        reply(10, resumed("paginated")),
        reply(20, page(json!([item("one", "two", &text)]), json!("older"))),
        reply(21, page(json!([turn("one", "completed")]), Value::Null)),
        reply(22, resumed("paginated")),
        reply(23, page(json!([item("one", "one", &text)]), Value::Null)),
        reply(24, page(json!([turn("one", "completed")]), Value::Null)),
    ])
    .await;
    let mut restored_bytes = 0;
    for (cursor, expected, next) in [("", "two", json!("older")), ("older", "one", Value::Null)] {
        let pages = fixture
            .client
            .read_codex_thread("thread-one", cursor, None)
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
        assert_eq!(pages.len(), 3);
        for page in &pages {
            let size = serde_json::to_vec(&page.snapshot.result).unwrap().len();
            assert!(size <= MAX_GUEST_JSON_BYTES);
            restored_bytes += size;
        }
        assert_eq!(pages[1].snapshot.result["data"][0]["item"]["id"], expected);
        assert_eq!(pages[1].snapshot.result["olderCursor"], next);
    }
    assert!(restored_bytes > MAX_GUEST_JSON_BYTES);
    let requests = fixture.requests.lock().unwrap();
    assert_eq!(requests[4]["params"]["cursor"], "older");
    assert_eq!(requests[4]["params"]["sortDirection"], "desc");
}

#[tokio::test]
async fn rejects_a_cursor_that_does_not_advance() {
    let fixture = fixture(vec![
        reply(10, resumed("paginated")),
        reply(20, page(json!([item("one", "one", "a")]), json!("same"))),
    ])
    .await;
    assert!(matches!(
        fixture
            .client
            .read_codex_thread("thread-one", "same", None)
            .await
            .unwrap()
            .try_collect::<Vec<_>>()
            .await,
        Err(GuestError::InvalidCodexHistory(
            "invalid or repeated history cursor"
        ))
    ));
}

#[tokio::test]
async fn rejects_mismatched_thread_identity_and_unknown_history_mode() {
    for mut response in [resumed("paginated"), resumed("future-format")] {
        if response["thread"]["historyMode"] == "paginated" {
            response["thread"]["id"] = json!("another-thread");
        }
        let fixture = fixture(vec![reply(10, response)]).await;
        assert!(matches!(
            fixture
                .client
                .read_codex_thread("thread-one", "", None)
                .await,
            Err(GuestError::InvalidCodexHistory(_))
        ));
        assert_eq!(fixture.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn does_not_fetch_history_ahead_of_the_reader_and_stops_on_drop() {
    let fixture = fixture(vec![
        reply(10, resumed("paginated")),
        reply(20, page(json!([item("one", "one", "page")]), Value::Null)),
        reply(21, page(json!([turn("one", "completed")]), Value::Null)),
    ])
    .await;
    let mut history = fixture
        .client
        .read_codex_thread("thread-one", "", None)
        .await
        .unwrap();
    assert_eq!(fixture.requests.lock().unwrap().len(), 1);
    assert_eq!(
        history.next().await.unwrap().unwrap().part,
        CodexHistoryPart::Thread
    );
    assert_eq!(fixture.requests.lock().unwrap().len(), 1);
    assert_eq!(
        history.next().await.unwrap().unwrap().part,
        CodexHistoryPart::Items
    );
    assert_eq!(fixture.requests.lock().unwrap().len(), 2);
    drop(history);
    tokio::task::yield_now().await;
    assert_eq!(fixture.requests.lock().unwrap().len(), 2);
}

#[test]
fn bounds_aggregate_history_bytes_for_individually_valid_utf8_pages() {
    let response = CodexCallResult {
        result: json!({"text": "🌍".repeat(1024 * 1024)}),
        event_sequence: 1,
    };
    assert!(serde_json::to_vec(&response.result).unwrap().len() < MAX_GUEST_JSON_BYTES);
    let mut budget = HistoryBudget::default();
    for _ in 0..15 {
        budget.include(&response).unwrap();
    }
    assert!(matches!(
        budget.include(&response),
        Err(GuestError::ResponseTooLarge(limit)) if limit == 64 * 1024 * 1024
    ));
}

#[test]
fn bounds_each_history_page_and_the_number_of_pages() {
    let mut budget = HistoryBudget::default();
    let response = CodexCallResult {
        result: json!({"text": "x".repeat(MAX_GUEST_JSON_BYTES)}),
        event_sequence: 1,
    };
    assert!(matches!(
        budget.include(&response),
        Err(GuestError::ResponseTooLarge(MAX_GUEST_JSON_BYTES))
    ));
    let mut budget = HistoryBudget::default();
    let response = CodexCallResult {
        result: json!({}),
        event_sequence: 1,
    };
    for _ in 0..MAX_HISTORY_PAGES {
        budget.include(&response).unwrap();
    }
    assert!(matches!(
        budget.include(&response),
        Err(GuestError::InvalidCodexHistory("too many history pages"))
    ));
}
