//! OpenSky client behavior against a mock server: authentication, status
//! mapping and credit tracking. Uses only the public API.

use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use sky_karen::domain::{BoundingBox, Icao24};
use sky_karen::opensky::{Area, At, Bucket, Client, Credentials, Error, StatesQuery};
use url::Url;
use wiremock::matchers::{body_string_contains, header, method, path, query_param};
use wiremock::{Mock, MockServer, ResponseTemplate};

const STATES: &str = include_str!("fixtures/opensky/states_region.json");
const TRACK: &str = include_str!("fixtures/opensky/track_live.json");

fn client(server: &MockServer) -> Client {
    Client::builder(Credentials::new("test-client", "test-secret"))
        .api_base_url(server_url(server, "/api"))
        .token_url(server_url(server, "/token"))
        .build()
        .unwrap()
}

fn server_url(server: &MockServer, path: &str) -> Url {
    Url::parse(&format!("{}{path}", server.uri())).unwrap()
}

fn token(value: &str) -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(serde_json::json!({
        "access_token": value, "expires_in": 1800, "token_type": "Bearer"
    }))
}

fn states_ok() -> ResponseTemplate {
    ResponseTemplate::new(200)
        .insert_header("X-Rate-Limit-Remaining", "3998")
        .set_body_string(STATES)
}

/// Serves `value` from the token endpoint for the next `times` requests.
async fn mount_token(server: &MockServer, value: &str, times: u64) {
    Mock::given(method("POST"))
        .and(path("/token"))
        .and(body_string_contains("grant_type=client_credentials"))
        .respond_with(token(value))
        .up_to_n_times(times)
        .expect(times)
        .mount(server)
        .await;
}

fn new_york() -> StatesQuery {
    StatesQuery::latest(Area::Region(
        BoundingBox::new(39.0, -76.0, 42.0, -72.0).unwrap(),
    ))
}

#[tokio::test]
async fn token_is_fetched_once_and_reused() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(method("GET"))
        .and(path("/api/states/all"))
        .and(header("authorization", "Bearer t1"))
        .respond_with(states_ok())
        .expect(2)
        .mount(&server)
        .await;

    let client = client(&server);
    client.states(&new_york()).await.unwrap();
    let snapshot = client.states(&new_york()).await.unwrap();
    assert_eq!(snapshot.states.len(), 3);
}

#[tokio::test]
async fn region_query_sends_its_bounds_and_always_requests_categories() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(method("GET"))
        .and(path("/api/states/all"))
        .and(query_param("lamin", "39"))
        .and(query_param("lomin", "-76"))
        .and(query_param("lamax", "42"))
        .and(query_param("lomax", "-72"))
        .and(query_param("extended", "1"))
        .respond_with(states_ok())
        .expect(1)
        .mount(&server)
        .await;

    client(&server).states(&new_york()).await.unwrap();
}

#[tokio::test]
async fn credit_balance_is_tracked_per_bucket() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(states_ok())
        .mount(&server)
        .await;

    let client = client(&server);
    assert_eq!(client.remaining_credits(Bucket::States), None);
    client.states(&new_york()).await.unwrap();
    assert_eq!(client.remaining_credits(Bucket::States), Some(3998));
    assert_eq!(client.remaining_credits(Bucket::Tracks), None);
}

#[tokio::test]
async fn rejected_token_is_refreshed_and_the_request_retried_once() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    mount_token(&server, "t2", 1).await;
    Mock::given(header("authorization", "Bearer t1"))
        .respond_with(ResponseTemplate::new(401))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(header("authorization", "Bearer t2"))
        .respond_with(states_ok())
        .expect(1)
        .mount(&server)
        .await;

    client(&server).states(&new_york()).await.unwrap();
}

#[tokio::test]
async fn a_second_rejection_is_reported_without_further_retries() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    mount_token(&server, "t2", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(ResponseTemplate::new(401))
        .expect(2)
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    assert!(matches!(error, Error::Unauthorized), "{error:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_rejections_trigger_a_single_refresh() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    mount_token(&server, "t2", 1).await;
    // Delaying the rejection lets every request pick up `t1` before any is refused.
    Mock::given(header("authorization", "Bearer t1"))
        .respond_with(ResponseTemplate::new(401).set_delay(Duration::from_millis(100)))
        .expect(8)
        .mount(&server)
        .await;
    Mock::given(header("authorization", "Bearer t2"))
        .respond_with(states_ok())
        .expect(8)
        .mount(&server)
        .await;

    let client = client(&server);
    let query = new_york();
    let requests: Vec<_> = (0..8)
        .map(|_| {
            let client = client.clone();
            tokio::spawn(async move { client.states(&query).await })
        })
        .collect();
    for request in requests {
        request.await.unwrap().unwrap();
    }
    // `expect(1)` on each token mock asserts exactly two token requests on drop.
}

#[tokio::test]
async fn rejected_credentials_stop_before_any_api_call() {
    let server = MockServer::start().await;
    Mock::given(path("/token"))
        .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
            "error": "invalid_client",
            "error_description": "Invalid client or Invalid client credentials"
        })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(path("/api/states/all"))
        .respond_with(states_ok())
        .expect(0)
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    match error {
        Error::CredentialsRejected { status, message } => {
            assert_eq!(status, 401);
            assert_eq!(message, "Invalid client or Invalid client credentials");
        }
        other => panic!("unexpected error: {other:?}"),
    }
}

#[tokio::test]
async fn malformed_token_request_is_a_credentials_error_with_the_keycloak_code() {
    let server = MockServer::start().await;
    Mock::given(path("/token"))
        .respond_with(
            ResponseTemplate::new(400)
                .set_body_json(serde_json::json!({ "error": "unauthorized_client" })),
        )
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    match error {
        Error::CredentialsRejected { status, message } => {
            assert_eq!(status, 400);
            assert_eq!(message, "unauthorized_client");
        }
        other => panic!("unexpected error: {other:?}"),
    }
}

#[tokio::test]
async fn token_endpoint_outage_is_not_mistaken_for_bad_credentials() {
    let server = MockServer::start().await;
    Mock::given(path("/token"))
        .respond_with(ResponseTemplate::new(503).set_body_string("maintenance"))
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    assert!(
        matches!(error, Error::Provider { status: 503, .. }),
        "{error:?}"
    );
}

#[tokio::test]
async fn exhausted_credits_report_the_bucket_and_wait() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(
            ResponseTemplate::new(429).insert_header("X-Rate-Limit-Retry-After-Seconds", "120"),
        )
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    assert_eq!(error.to_string(), "OpenSky states credits are exhausted");
    match error {
        Error::RateLimited {
            bucket,
            retry_after,
        } => {
            assert_eq!(bucket, Bucket::States);
            assert_eq!(retry_after, Some(Duration::from_secs(120)));
        }
        other => panic!("unexpected error: {other:?}"),
    }
}

#[tokio::test]
async fn history_beyond_an_hour_is_rejected_before_sending() {
    let server = MockServer::start().await;
    Mock::given(path("/api/states/all"))
        .respond_with(states_ok())
        .expect(0)
        .mount(&server)
        .await;

    let requested = Timestamp::now() - SignedDuration::from_hours(2);
    let query = StatesQuery {
        area: Area::Global,
        at: At::Time(requested),
    };
    let error = client(&server).states(&query).await.unwrap_err();
    assert!(matches!(error, Error::TimeOutOfRange { requested: r } if r == requested));
}

#[tokio::test]
async fn future_times_are_rejected_before_sending() {
    let server = MockServer::start().await;
    Mock::given(path("/api/states/all"))
        .respond_with(states_ok())
        .expect(0)
        .mount(&server)
        .await;

    let query = StatesQuery {
        area: Area::Global,
        at: At::Time(Timestamp::now() + SignedDuration::from_mins(10)),
    };
    let error = client(&server).states(&query).await.unwrap_err();
    assert!(matches!(error, Error::TimeOutOfRange { .. }), "{error:?}");
}

#[tokio::test]
async fn provider_refusal_of_history_maps_to_time_out_of_range() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(ResponseTemplate::new(403).set_body_string(
            "Historical data more than 1 hour ago can only be retrieved with /states/own",
        ))
        .mount(&server)
        .await;

    let requested = Timestamp::now() - SignedDuration::from_mins(59);
    let query = StatesQuery {
        area: Area::Global,
        at: At::Time(requested),
    };
    let error = client(&server).states(&query).await.unwrap_err();
    assert!(matches!(error, Error::TimeOutOfRange { .. }), "{error:?}");
}

#[tokio::test]
async fn live_track_is_decoded_and_charged_to_the_tracks_bucket() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/tracks/all"))
        .and(query_param("icao24", "abc123"))
        .and(query_param("time", "0"))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("X-Rate-Limit-Remaining", "3992")
                .set_body_string(TRACK),
        )
        .mount(&server)
        .await;

    let client = client(&server);
    let icao24: Icao24 = "abc123".parse().unwrap();
    let track = client.live_track(icao24).await.unwrap().unwrap();
    assert_eq!(track.icao24, icao24);
    assert_eq!(client.remaining_credits(Bucket::Tracks), Some(3992));
    assert_eq!(client.remaining_credits(Bucket::States), None);
}

#[tokio::test]
async fn missing_live_track_is_none() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/tracks/all"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&server)
        .await;

    let track = client(&server)
        .live_track("abc123".parse().unwrap())
        .await
        .unwrap();
    assert_eq!(track, None);
}

#[tokio::test]
async fn states_not_found_is_a_provider_error_not_an_empty_snapshot() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(ResponseTemplate::new(404).set_body_string("not here"))
        .mount(&server)
        .await;

    let error = client(&server)
        .states(&StatesQuery::latest(Area::Global))
        .await
        .unwrap_err();
    assert!(
        matches!(error, Error::Provider { status: 404, ref message } if message == "not here"),
        "{error:?}"
    );
}

#[tokio::test]
async fn malformed_body_is_a_decode_error() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(ResponseTemplate::new(200).set_body_string("<html>maintenance</html>"))
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    assert!(matches!(error, Error::Decode(_)), "{error:?}");
}

#[tokio::test]
async fn server_errors_carry_status_and_body() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(ResponseTemplate::new(503).set_body_string("upstream unavailable"))
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    match error {
        Error::Provider { status, message } => {
            assert_eq!(status, 503);
            assert_eq!(message, "upstream unavailable");
        }
        other => panic!("unexpected error: {other:?}"),
    }
}

// ---- Did the request reach OpenSky? (S-12) ---------------------------------

/// An address on this machine that refuses connections: the port of a
/// listener that was just closed.
fn refused_url(path: &str) -> Url {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    Url::parse(&format!("http://127.0.0.1:{port}{path}")).unwrap()
}

#[tokio::test]
async fn a_refused_connection_is_not_sent() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    let client = Client::builder(Credentials::new("test-client", "test-secret"))
        .api_base_url(refused_url("/api"))
        .token_url(server_url(&server, "/token"))
        .build()
        .unwrap();

    let error = client.states(&new_york()).await.unwrap_err();
    assert!(matches!(error, Error::Transport(_)), "{error:?}");
    assert!(error.not_sent(), "{error:?}");
}

#[tokio::test]
async fn a_refused_token_connection_is_not_sent() {
    let client = Client::builder(Credentials::new("test-client", "test-secret"))
        .api_base_url(refused_url("/api"))
        .token_url(refused_url("/token"))
        .build()
        .unwrap();

    let error = client.states(&new_york()).await.unwrap_err();
    assert!(matches!(error, Error::Transport(_)), "{error:?}");
    assert!(error.not_sent(), "{error:?}");
}

#[tokio::test]
async fn a_host_that_does_not_resolve_is_not_sent() {
    // `.invalid` never resolves (RFC 2606), so no packet leaves for it.
    let url = |path: &str| Url::parse(&format!("http://opensky.invalid{path}")).unwrap();
    let client = Client::builder(Credentials::new("test-client", "test-secret"))
        .api_base_url(url("/api"))
        .token_url(url("/token"))
        .build()
        .unwrap();

    let error = client.states(&new_york()).await.unwrap_err();
    assert!(matches!(error, Error::Transport(_)), "{error:?}");
    assert!(error.not_sent(), "{error:?}");
}

#[tokio::test]
async fn rejected_credentials_are_not_sent() {
    let server = MockServer::start().await;
    Mock::given(path("/token"))
        .respond_with(ResponseTemplate::new(401).set_body_json(serde_json::json!({
            "error": "invalid_client", "error_description": "Invalid client credentials"
        })))
        .mount(&server)
        .await;
    Mock::given(path("/api/states/all"))
        .respond_with(states_ok())
        .expect(0)
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    assert!(
        matches!(error, Error::CredentialsRejected { .. }),
        "{error:?}"
    );
    assert!(error.not_sent(), "{error:?}");
}

#[tokio::test]
async fn a_timeout_after_the_request_was_sent_counts_as_sent() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 1).await;
    Mock::given(path("/api/states/all"))
        .respond_with(states_ok().set_delay(Duration::from_secs(5)))
        .expect(1)
        .mount(&server)
        .await;
    let client = Client::builder(Credentials::new("test-client", "test-secret"))
        .api_base_url(server_url(&server, "/api"))
        .token_url(server_url(&server, "/token"))
        .timeout(Duration::from_millis(300))
        .build()
        .unwrap();

    let error = client.states(&new_york()).await.unwrap_err();
    assert!(matches!(error, Error::Transport(_)), "{error:?}");
    assert!(!error.not_sent(), "{error:?}");
}

#[tokio::test]
async fn answers_from_opensky_count_as_sent() {
    for response in [
        ResponseTemplate::new(503).set_body_string("upstream unavailable"),
        ResponseTemplate::new(500),
        ResponseTemplate::new(404),
        ResponseTemplate::new(200).set_body_string("<html>maintenance</html>"),
        ResponseTemplate::new(429),
    ] {
        let server = MockServer::start().await;
        mount_token(&server, "t1", 1).await;
        Mock::given(path("/api/states/all"))
            .respond_with(response)
            .mount(&server)
            .await;

        let error = client(&server).states(&new_york()).await.unwrap_err();
        assert!(!error.not_sent(), "{error:?}");
    }
}

#[tokio::test]
async fn a_token_refused_twice_counts_as_sent() {
    let server = MockServer::start().await;
    mount_token(&server, "t1", 2).await;
    Mock::given(path("/api/states/all"))
        .respond_with(ResponseTemplate::new(401))
        .mount(&server)
        .await;

    let error = client(&server).states(&new_york()).await.unwrap_err();
    assert!(matches!(error, Error::Unauthorized), "{error:?}");
    assert!(!error.not_sent(), "{error:?}");
}

#[test]
fn non_http_urls_are_rejected_at_build_time() {
    let build = |url: &str| {
        Client::builder(Credentials::new("test-client", "test-secret"))
            .api_base_url(Url::parse(url).unwrap())
            .build()
    };
    assert!(matches!(
        build("ftp://example.com/api"),
        Err(Error::Configuration(_))
    ));
    assert!(build("https://example.com/api").is_ok());
}
