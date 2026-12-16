//! `GET /tracks/all`: the path an aircraft is flying.

use reqwest::StatusCode;

use super::client::Client;
use super::credits::Bucket;
use super::error::Error;
use super::wire;
use crate::domain::{Icao24, Track};

impl Client {
    /// The path an aircraft has flown on its current flight, or `None` if
    /// OpenSky has no live track for it.
    ///
    /// Waypoints are sparse: OpenSky adds one when the track turns by more than
    /// 2.5°, the altitude changes by more than 100 m, the on-ground state
    /// changes, or 15 minutes pass.
    ///
    /// Costs 4 credits from [`Bucket::Tracks`].
    ///
    /// # Errors
    /// See [`Error`].
    #[tracing::instrument(skip(self), fields(%icao24))]
    pub async fn live_track(&self, icao24: Icao24) -> Result<Option<Track>, Error> {
        let params = [("icao24", icao24.to_string()), ("time", "0".to_owned())];
        let reply = self.call(Bucket::Tracks, "tracks/all", &params).await?;
        // OpenSky answers 404 when it has no live track for the aircraft.
        if reply.status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        wire::decode_track(&reply.success()?).map_err(|e| Error::Decode(Box::new(e)))
    }
}
