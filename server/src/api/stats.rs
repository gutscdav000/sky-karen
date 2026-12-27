//! `GET /api/v1/stats`. Not implemented yet.

use super::ApiError;

pub(super) async fn get_stats() -> ApiError {
    ApiError::NotFound("not implemented".into())
}
