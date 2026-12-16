//! Authorized GET requests to the OpenSky API.
//!
//! This layer only knows about access tokens. It answers 401 by refreshing the
//! token once and retrying; every other status goes back to the caller as is.

use reqwest::{Response, StatusCode};
use url::Url;

use super::auth::{AccessToken, TokenProvider};
use super::error::Error;

pub(super) struct Http {
    client: reqwest::Client,
    base_url: Url,
    auth: TokenProvider,
}

impl Http {
    /// `base_url` must end in `/` so that paths are appended to it.
    pub(super) fn new(client: reqwest::Client, base_url: Url, auth: TokenProvider) -> Self {
        Self {
            client,
            base_url,
            auth,
        }
    }

    pub(super) fn base_url(&self) -> &Url {
        &self.base_url
    }

    /// GETs `path` with a bearer token, refreshing the token and retrying
    /// once if it is rejected.
    ///
    /// # Errors
    /// [`Error::Unauthorized`] if a fresh token is also rejected, token
    /// endpoint errors, and [`Error::Transport`].
    pub(super) async fn get(
        &self,
        path: &str,
        params: &[(&str, String)],
    ) -> Result<Response, Error> {
        let url = self
            .base_url
            .join(path)
            .map_err(|e| Error::Configuration(e.to_string()))?;

        let token = self.auth.token().await?;
        let response = self.send(&url, params, &token).await?;
        if response.status() != StatusCode::UNAUTHORIZED {
            return Ok(response);
        }

        tracing::debug!("access token rejected; refreshing");
        let token = self.auth.refresh(&token).await?;
        let response = self.send(&url, params, &token).await?;
        if response.status() == StatusCode::UNAUTHORIZED {
            return Err(Error::Unauthorized);
        }
        Ok(response)
    }

    async fn send(
        &self,
        url: &Url,
        params: &[(&str, String)],
        token: &AccessToken,
    ) -> Result<Response, Error> {
        self.client
            .get(url.clone())
            .query(params)
            .bearer_auth(token.secret())
            .send()
            .await
            .map_err(|e| Error::Transport(Box::new(e)))
    }
}
