//! The contract's error body: `{"error":{"code","message","retry_after_s"}}`.

use std::num::NonZeroU32;

use axum::Json;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use thiserror::Error;

use crate::live::NotAdmitted;

/// An error that a handler returns. It renders as the contract's `Error`
/// (400, 404, 409) or `ErrorUnavailable` (503) body.
///
/// The 503 variants always carry a retry delay, so the `Retry-After` header
/// and `error.retry_after_s` are always present on a 503, as the contract
/// requires.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ApiError {
    /// `400 bad_request`: a parameter is malformed, out of range or unknown.
    #[error("bad request: {0}")]
    BadRequest(String),

    /// `404 not_found`: the resource or route does not exist.
    #[error("not found: {0}")]
    NotFound(String),

    /// `409 session_released`: the request's session has given its slot back.
    #[error("session released")]
    SessionReleased,

    /// `503 upstream_unavailable`: the upstream provider failed and the
    /// server has no usable data.
    #[error("upstream unavailable: {message}")]
    UpstreamUnavailable {
        /// Description for a human.
        message: String,
        /// Seconds before a retry can succeed.
        retry_after_s: NonZeroU32,
    },

    /// `503 budget_exhausted`: the upstream credit budget is spent and the
    /// server has no usable data.
    #[error("budget exhausted: {message}")]
    BudgetExhausted {
        /// Description for a human.
        message: String,
        /// Seconds before a retry can succeed.
        retry_after_s: NonZeroU32,
    },

    /// `503 at_capacity`: every session slot is taken, and the request's
    /// session holds none.
    #[error("at capacity")]
    AtCapacity,
}

/// Seconds a rejected client waits before it asks again. Slots free up at
/// any time, when a page is hidden or a lease ends; a retry costs the server
/// one map lookup. Clients add their own backoff and jitter.
const AT_CAPACITY_RETRY_S: NonZeroU32 = NonZeroU32::new(15).unwrap();

const AT_CAPACITY_MESSAGE: &str = "Sky Karen is at capacity right now. Please try again shortly.";

const SESSION_RELEASED_MESSAGE: &str = "This session was released. Use a new X-Viewer-Id.";

impl From<NotAdmitted> for ApiError {
    fn from(reason: NotAdmitted) -> Self {
        match reason {
            NotAdmitted::AtCapacity => Self::AtCapacity,
            NotAdmitted::Released => Self::SessionReleased,
        }
    }
}

impl ApiError {
    /// The HTTP status code of this error.
    #[must_use]
    pub fn status(&self) -> StatusCode {
        match self {
            Self::BadRequest(_) => StatusCode::BAD_REQUEST,
            Self::NotFound(_) => StatusCode::NOT_FOUND,
            Self::SessionReleased => StatusCode::CONFLICT,
            Self::UpstreamUnavailable { .. } | Self::BudgetExhausted { .. } | Self::AtCapacity => {
                StatusCode::SERVICE_UNAVAILABLE
            }
        }
    }

    /// The contract's machine-readable error code.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::BadRequest(_) => "bad_request",
            Self::NotFound(_) => "not_found",
            Self::SessionReleased => "session_released",
            Self::UpstreamUnavailable { .. } => "upstream_unavailable",
            Self::BudgetExhausted { .. } => "budget_exhausted",
            Self::AtCapacity => "at_capacity",
        }
    }

    fn parts(&self) -> (&str, Option<NonZeroU32>) {
        match self {
            Self::BadRequest(message) | Self::NotFound(message) => (message, None),
            Self::SessionReleased => (SESSION_RELEASED_MESSAGE, None),
            Self::UpstreamUnavailable {
                message,
                retry_after_s,
            }
            | Self::BudgetExhausted {
                message,
                retry_after_s,
            } => (message, Some(*retry_after_s)),
            Self::AtCapacity => (AT_CAPACITY_MESSAGE, Some(AT_CAPACITY_RETRY_S)),
        }
    }
}

#[derive(Serialize)]
struct Body<'a> {
    error: ErrorBody<'a>,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: &'static str,
    message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_after_s: Option<NonZeroU32>,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (message, retry_after_s) = self.parts();
        let body = Body {
            error: ErrorBody {
                code: self.code(),
                message,
                retry_after_s,
            },
        };
        let mut response = (self.status(), Json(body)).into_response();
        if let Some(seconds) = retry_after_s {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(seconds.get()));
        }
        response
    }
}

#[cfg(test)]
mod tests {
    use axum::body::to_bytes;
    use serde_json::{Value, json};

    use super::*;

    async fn render(error: ApiError) -> (StatusCode, Option<String>, Value) {
        let response = error.into_response();
        let status = response.status();
        let retry_after = response
            .headers()
            .get(header::RETRY_AFTER)
            .map(|v| v.to_str().unwrap().to_owned());
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, retry_after, serde_json::from_slice(&bytes).unwrap())
    }

    fn secs(n: u32) -> NonZeroU32 {
        NonZeroU32::new(n).unwrap()
    }

    #[tokio::test]
    async fn bad_request_is_400_without_retry_after() {
        let (status, retry, body) = render(ApiError::BadRequest("bad bbox".into())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(retry, None);
        assert_eq!(
            body,
            json!({"error": {"code": "bad_request", "message": "bad bbox"}})
        );
    }

    #[tokio::test]
    async fn not_found_is_404_without_retry_after() {
        let (status, retry, body) = render(ApiError::NotFound("no such thing".into())).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(retry, None);
        assert_eq!(
            body,
            json!({"error": {"code": "not_found", "message": "no such thing"}})
        );
    }

    #[tokio::test]
    async fn unavailable_errors_are_503_with_matching_retry_after() {
        let cases = [
            (
                ApiError::UpstreamUnavailable {
                    message: "down".into(),
                    retry_after_s: secs(60),
                },
                "upstream_unavailable",
                60,
            ),
            (
                ApiError::BudgetExhausted {
                    message: "spent".into(),
                    retry_after_s: secs(3600),
                },
                "budget_exhausted",
                3600,
            ),
            (ApiError::AtCapacity, "at_capacity", 15),
        ];
        for (error, code, seconds) in cases {
            let message = match &error {
                ApiError::UpstreamUnavailable { message, .. }
                | ApiError::BudgetExhausted { message, .. } => message.clone(),
                ApiError::AtCapacity => AT_CAPACITY_MESSAGE.into(),
                _ => unreachable!(),
            };
            let (status, retry, body) = render(error).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
            assert_eq!(retry, Some(seconds.to_string()));
            assert_eq!(
                body,
                json!({"error": {"code": code, "message": message, "retry_after_s": seconds}})
            );
        }
    }
}
