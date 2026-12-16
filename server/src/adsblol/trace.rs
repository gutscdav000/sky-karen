//! `GET /1/trace/{full|recent}/{hex}`: one aircraft's stored positions.

use reqwest::StatusCode;

use super::client::Client;
use super::dto;
use super::error::Error;
use super::types::{Trace, TraceSpan};
use crate::domain::Icao24;

impl Client {
    /// One aircraft's stored trace, or `None` if ADSB.lol has none.
    ///
    /// Spends one request from the daily budget, even when the answer is `None`.
    ///
    /// # Errors
    /// [`Error::BudgetExhausted`] before sending if the budget is spent, plus
    /// the errors described on [`Error`].
    #[tracing::instrument(skip(self), fields(%icao24))]
    pub async fn trace(&self, icao24: Icao24, span: TraceSpan) -> Result<Option<Trace>, Error> {
        let path = format!("1/trace/{}/{icao24}", span.path_segment());
        let reply = self.call(&path).await?;
        // ADSB.lol answers 404 when it has no stored trace for the aircraft.
        if reply.status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        dto::decode_trace(&reply.success()?)
            .map(Some)
            .map_err(|e| Error::Decode(Box::new(e)))
    }
}
