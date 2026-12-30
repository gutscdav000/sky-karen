//! The live service against a mock OpenSky: the real client, the real loop.
//! Spends no credits. Paused-time tests of the loop's timing live in
//! `src/live/service/tests.rs`; these run on real time, because the HTTP
//! client's own timeout would fire under tokio's auto-advancing paused clock.

use std::sync::Arc;
use std::time::Duration;

use sky_karen::domain::BoundingBox;
use sky_karen::live::governor::{Status, Tier};
use sky_karen::live::{LiveConfig, LiveService, LiveStatus};
use sky_karen::opensky::{Client, Credentials};
use url::Url;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const STATES: &str = include_str!("fixtures/opensky/states_region.json");

fn client(server: &MockServer) -> Client {
    let url = |path: &str| Url::parse(&format!("{}{path}", server.uri())).unwrap();
    Client::builder(Credentials::new("test-client", "test-secret"))
        .api_base_url(url("/api"))
        .token_url(url("/token"))
        .build()
        .unwrap()
}

async fn mount_token(server: &MockServer) {
    Mock::given(method("POST"))
        .and(path("/token"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "access_token": "t1", "expires_in": 1800, "token_type": "Bearer"
        })))
        .mount(server)
        .await;
}

async fn mount_states(server: &MockServer, response: ResponseTemplate, times: u64) {
    Mock::given(method("GET"))
        .and(path("/api/states/all"))
        .respond_with(response)
        .expect(times)
        .mount(server)
        .await;
}

fn start(server: &MockServer) -> (Arc<LiveService>, tokio::task::JoinHandle<()>) {
    let service = Arc::new(LiveService::new(client(server), LiveConfig::default(), 1).unwrap());
    let task = service.spawn();
    (service, task)
}

fn north_america() -> BoundingBox {
    BoundingBox::new(20.0, -130.0, 55.0, -60.0).unwrap()
}

/// Waits up to 5 s for the status to satisfy `done`.
async fn wait_for(service: &LiveService, done: impl Fn(&LiveStatus) -> bool) -> LiveStatus {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let status = service.status();
            if done(&status) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the service did not reach the expected status in time")
}

#[tokio::test]
async fn a_first_viewer_gets_a_global_poll_whose_rows_reach_the_store() {
    let server = MockServer::start().await;
    mount_token(&server).await;
    let ok = ResponseTemplate::new(200)
        .insert_header("X-Rate-Limit-Remaining", "3996")
        .set_body_string(STATES);
    mount_states(&server, ok, 1).await;
    let (service, task) = start(&server);

    service
        .register_viewer("viewer-1", north_america(), None)
        .unwrap();
    let status = wait_for(&service, |status| status.epoch == 1).await;

    assert_eq!(service.read_store(sky_karen::live::AircraftStore::len), 3);
    assert_eq!(status.status, Status::Ok);
    assert_eq!(status.tier, Tier::Full);
    assert_eq!(status.last_fetch.ok, Some(true));
    assert_eq!(status.budgets[0].remaining, Some(3996));
    let requests = server.received_requests().await.unwrap();
    let states_request = requests
        .iter()
        .find(|request| request.url.path() == "/api/states/all")
        .unwrap();
    assert!(
        !states_request.url.query().unwrap_or("").contains("lamin"),
        "the cold start is global"
    );
    task.abort();
}

#[tokio::test]
async fn a_429_pauses_the_lane_and_degrades_the_status() {
    let server = MockServer::start().await;
    mount_token(&server).await;
    let limited =
        ResponseTemplate::new(429).insert_header("X-Rate-Limit-Retry-After-Seconds", "600");
    mount_states(&server, limited, 1).await;
    let (service, task) = start(&server);

    service
        .register_viewer("viewer-1", north_america(), None)
        .unwrap();
    let status = wait_for(&service, |status| status.last_fetch.ok == Some(false)).await;

    assert_eq!(status.governor_status, Status::Degraded);
    assert_eq!(status.epoch, 0, "nothing was ingested");
    // The paused lane sends nothing more; the mock expects exactly 1 call.
    tokio::time::sleep(Duration::from_millis(300)).await;
    task.abort();
}

#[tokio::test]
async fn without_viewers_nothing_is_requested() {
    let server = MockServer::start().await;
    mount_token(&server).await;
    mount_states(
        &server,
        ResponseTemplate::new(200).set_body_string(STATES),
        0,
    )
    .await;
    let (service, task) = start(&server);

    tokio::time::sleep(Duration::from_millis(300)).await;

    assert_eq!(service.status().last_fetch.at, None);
    task.abort();
}

// ---- The credit ledger (S-12) ----------------------------------------------

/// A client whose token endpoint is the mock and whose API refuses
/// connections: the port of a listener that was just closed.
fn client_with_refused_api(server: &MockServer) -> Client {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    Client::builder(Credentials::new("test-client", "test-secret"))
        .api_base_url(Url::parse(&format!("http://127.0.0.1:{port}/api")).unwrap())
        .token_url(Url::parse(&format!("{}/token", server.uri())).unwrap())
        .build()
        .unwrap()
}

#[tokio::test]
async fn a_poll_that_never_reached_opensky_is_not_charged() {
    let server = MockServer::start().await;
    mount_token(&server).await;
    let service = Arc::new(
        LiveService::new(client_with_refused_api(&server), LiveConfig::default(), 1).unwrap(),
    );
    let task = service.spawn();

    service
        .register_viewer("viewer-1", north_america(), None)
        .unwrap();
    let status = wait_for(&service, |status| status.last_fetch.ok == Some(false)).await;

    assert_eq!(status.budgets[0].ledger_spent, 0);
    assert_eq!(status.budgets[0].ledger_remaining, 4_000);
    assert_eq!(status.tier, Tier::Full);
    task.abort();
}

#[tokio::test]
async fn a_poll_that_opensky_answered_with_a_server_error_is_charged() {
    let server = MockServer::start().await;
    mount_token(&server).await;
    mount_states(&server, ResponseTemplate::new(503), 1).await;
    let (service, task) = start(&server);

    service
        .register_viewer("viewer-1", north_america(), None)
        .unwrap();
    let status = wait_for(&service, |status| status.last_fetch.ok == Some(false)).await;

    assert_eq!(status.budgets[0].ledger_spent, 4, "the global poll's cost");
    assert_eq!(status.budgets[0].ledger_remaining, 3_996);
    task.abort();
}
