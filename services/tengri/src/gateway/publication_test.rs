use super::{
    tests::{router_response, shared_gateway_state},
    *,
};
use crate::{
    auth::Principal,
    authz::WorkspaceAuthorization,
    grpc::proto::PreparedApp,
    ofz::proto::Action,
    publications::{self, Asset, StaticSite},
};
use kube::client::Body as KubeBody;
use sha2::{Digest, Sha256};
use tower::ServiceExt;
use uuid::Uuid;

fn site(content: &str) -> StaticSite {
    let revision = format!("{:x}", Sha256::digest(content));
    StaticSite {
        summary: PreparedApp {
            app_key: "c".repeat(64),
            name: "Bay".into(),
            revision: revision.clone(),
            files: vec!["index.html".into()],
            size_bytes: content.len() as u32,
        },
        assets: vec![Asset {
            path: "index.html".into(),
            revision,
            content: content.as_bytes().to_vec(),
        }],
    }
}

#[test]
fn publication_hosts_are_disjoint_from_private_preview_leases() {
    let domain = PreviewOrigin::parse(
        "https://tengri-{session}.proompteng.ai".into(),
        "https://proompteng.ai".into(),
    )
    .unwrap();
    let slug = "13ced4c53e917fa1110b35d5";
    let host = format!("app-{slug}.proompteng.ai");
    assert_eq!(domain.publication_slug(&host), Some(slug));
    assert!(domain.session_id(&host).is_none());
    for other in [
        format!("tengri-{slug}.proompteng.ai"),
        format!("{host}.bad"),
        format!("x@{host}"),
        format!("{host}:8443"),
        host.replace("app-", "app-g"),
        host.replace("13ce", "g3ce"),
    ] {
        assert!(domain.publication_slug(&other).is_none());
    }
}

#[tokio::test]
#[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
async fn runtime_shared_state_publication_transfers_a_full_build_and_restores_timeouts() {
    let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
    let state = shared_gateway_state(Client::new(service, "tengri")).await;
    let db = state.tickets.database();
    db.pool.resize(1); // Verify the same pooled session after commit.
    let uid = Uuid::new_v4().to_string();
    let owner = Principal::fixture(&"a".repeat(64), &uid, Action::AppPublish);
    let access = WorkspaceAuthorization::Fixture
        .access(&owner, &uid, &owner.context.runtime_epoch, "")
        .unwrap();
    let max_file = 4 * 1024 * 1024;
    let mut build = site(&"x".repeat(max_file));
    for (path, byte) in [("one.webp", 0), ("two.webp", 255)] {
        let content = vec![byte; max_file];
        build.summary.files.push(path.into());
        build.summary.size_bytes += content.len() as u32;
        build.assets.push(Asset {
            path: path.into(),
            revision: format!("{:x}", Sha256::digest(&content)),
            content,
        });
    }
    let live = publications::publish(db, &state.preview_origin, &uid, &access, build, "")
        .await
        .unwrap();
    assert_eq!(live.file_count, 3);
    assert_eq!(live.size_bytes, 12 * 1024 * 1024);
    let session = db.connection().await.unwrap();
    let settings = session
        .query_one(
            "SELECT current_setting('statement_timeout'), current_setting('lock_timeout')",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(settings.get::<_, &str>(0), "2s");
    assert_eq!(settings.get::<_, &str>(1), "1s");
    drop(session);
    let router = preview_router(state.clone());
    let host = live.url.strip_prefix("https://").unwrap();
    for (path, byte) in [("/", b'x'), ("/one.webp", 0), ("/two.webp", 255)] {
        let response = router_response(router.clone(), path, host).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = to_bytes(response.into_body(), max_file).await.unwrap();
        assert_eq!(bytes.len(), max_file);
        assert!(bytes.iter().all(|b| *b == byte));
    }
    publications::unpublish(db, &uid, &access, &live.app_key, &live.version)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires disposable shared TLS PostgreSQL from test-runtime.sh"]
async fn runtime_shared_state_publication_survives_sleep_rejects_stale_edits_and_revokes() {
    let (service, _handle) = tower_test::mock::pair::<Request<KubeBody>, Response<KubeBody>>();
    let state = shared_gateway_state(Client::new(service, "tengri")).await;
    let db = state.tickets.database();
    let uid = Uuid::new_v4().to_string();
    let owner = Principal::fixture(&"a".repeat(64), &uid, Action::AppPublish);
    let access = WorkspaceAuthorization::Fixture
        .access(&owner, &uid, &owner.context.runtime_epoch, "")
        .unwrap();
    let origin = &state.preview_origin;
    let first = publications::publish(db, origin, &uid, &access, site("<h1>First</h1>"), "")
        .await
        .unwrap();
    let host = first.url.strip_prefix("https://").unwrap();
    let router = preview_router(state.clone());
    assert_eq!(
        publications::list(db, origin, &uid).await.unwrap(),
        std::slice::from_ref(&first)
    );
    assert!(
        publications::list(db, origin, &Uuid::new_v4().to_string())
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        publications::publish(db, origin, &uid, &access, site("unexpected"), "")
            .await
            .is_err()
    );

    state.tickets.remove_agent(&uid).await.unwrap(); // session cleanup performed on sleep
    let response = router_response(router.clone(), "/", host).await;
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers();
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    assert!(!headers.contains_key(header::SET_COOKIE));
    let policy = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
    assert!(
        policy.contains("sandbox allow-scripts;")
            && !policy.contains("allow-same-origin")
            && policy.contains(&first.url)
    );
    assert_eq!(
        to_bytes(response.into_body(), 100).await.unwrap(),
        "<h1>First</h1>"
    );
    for private in [
        "/_tengri/bootstrap.js",
        "/_tengri/bridge.js",
        "/api/tengri",
        "/v1/preview/open",
        "/.env",
        "/missing.js",
    ] {
        assert_eq!(
            router_response(router.clone(), private, host)
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    for (method, status) in [
        (Method::HEAD, StatusCode::OK),
        (Method::POST, StatusCode::METHOD_NOT_ALLOWED),
    ] {
        let req = Request::builder()
            .uri("/")
            .method(method)
            .header(header::HOST, host)
            .header(header::COOKIE, "ignored=1")
            .body(Body::empty())
            .unwrap();
        let response = router.clone().oneshot(req).await.unwrap();
        assert_eq!(response.status(), status);
        assert!(
            to_bytes(response.into_body(), 128)
                .await
                .unwrap()
                .is_empty()
        );
    }
    let mut duplicate = site("invalid");
    duplicate.assets.push(Asset {
        path: "index.html".into(),
        revision: "b".repeat(64),
        content: vec![1],
    });
    assert!(
        publications::publish(db, origin, &uid, &access, duplicate, &first.version)
            .await
            .is_err()
    );
    assert_eq!(
        publications::list(db, origin, &uid).await.unwrap()[0].version,
        first.version
    );
    let (a, b) = tokio::join!(
        publications::publish(db, origin, &uid, &access, site("Second"), &first.version),
        publications::publish(db, origin, &uid, &access, site("Third"), &first.version)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let current = a.or(b).unwrap();
    assert_eq!(current.url, first.url);
    assert_ne!(current.version, first.version);
    assert!(
        publications::unpublish(db, &uid, &access, &first.app_key, &first.version)
            .await
            .is_err()
    );
    let bytes = to_bytes(
        router_response(router.clone(), "/", host).await.into_body(),
        100,
    )
    .await
    .unwrap();
    assert_eq!(format!("{:x}", Sha256::digest(&bytes)), current.revision);
    publications::unpublish(db, &uid, &access, &current.app_key, &current.version)
        .await
        .unwrap();
    assert_eq!(
        router_response(router.clone(), "/", host).await.status(),
        StatusCode::NOT_FOUND
    );
    let next = publications::publish(db, origin, &uid, &access, site("New site"), "")
        .await
        .unwrap();
    assert_ne!(first.url, next.url);
    publications::remove_workspace(db, &uid).await.unwrap();
    assert_eq!(
        router_response(router, "/", next.url.strip_prefix("https://").unwrap())
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
}
