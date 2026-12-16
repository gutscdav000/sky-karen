//! OAuth2 client-credentials authentication.
//!
//! A token is fetched on first use and kept until OpenSky rejects it; the
//! client then calls [`TokenProvider::refresh`] once. Refreshes are
//! single-flight: when several requests are rejected at once, only the first
//! fetches a new token and the rest reuse it.

use reqwest::StatusCode;
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use tokio::sync::Mutex;
use url::Url;

use super::error::Error;

/// An OpenSky API client ID and secret, created on the OpenSky account page.
///
/// The secret is never shown by `Debug` and is zeroed when dropped.
#[derive(Debug)]
pub struct Credentials {
    client_id: String,
    client_secret: SecretString,
}

impl Credentials {
    /// Wraps a client ID and secret.
    pub fn new(client_id: impl Into<String>, client_secret: impl Into<String>) -> Self {
        Self {
            client_id: client_id.into(),
            client_secret: SecretString::from(client_secret.into()),
        }
    }
}

/// A bearer token plus the generation it belongs to, so a rejected token can be
/// told apart from one another request already replaced.
#[derive(Clone)]
pub(super) struct AccessToken {
    value: SecretString,
    generation: u64,
}

impl AccessToken {
    pub(super) fn secret(&self) -> &str {
        self.value.expose_secret()
    }
}

pub(super) struct TokenProvider {
    http: reqwest::Client,
    token_url: Url,
    credentials: Credentials,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    token: Option<SecretString>,
    generation: u64,
}

impl TokenProvider {
    pub(super) fn new(http: reqwest::Client, token_url: Url, credentials: Credentials) -> Self {
        Self {
            http,
            token_url,
            credentials,
            state: Mutex::default(),
        }
    }

    /// The current token, fetching one if there is none yet.
    pub(super) async fn token(&self) -> Result<AccessToken, Error> {
        let mut state = self.state.lock().await;
        match &state.token {
            Some(value) => Ok(AccessToken {
                value: value.clone(),
                generation: state.generation,
            }),
            None => self.fetch(&mut state).await,
        }
    }

    /// Replaces `rejected` with a new token, unless another request already did.
    pub(super) async fn refresh(&self, rejected: &AccessToken) -> Result<AccessToken, Error> {
        let mut state = self.state.lock().await;
        if let Some(value) = &state.token
            && state.generation != rejected.generation
        {
            return Ok(AccessToken {
                value: value.clone(),
                generation: state.generation,
            });
        }
        self.fetch(&mut state).await
    }

    /// Fetches a token while holding the state lock, so concurrent callers wait.
    async fn fetch(&self, state: &mut State) -> Result<AccessToken, Error> {
        tracing::debug!("requesting OpenSky access token");
        let response = self
            .http
            .post(self.token_url.clone())
            .form(&[
                ("grant_type", "client_credentials"),
                ("client_id", self.credentials.client_id.as_str()),
                (
                    "client_secret",
                    self.credentials.client_secret.expose_secret(),
                ),
            ])
            .send()
            .await
            .map_err(|e| Error::Transport(Box::new(e)))?;

        let status = response.status();
        let body = response
            .bytes()
            .await
            .map_err(|e| Error::Transport(Box::new(e)))?;

        if !status.is_success() {
            let message = error_description(&body);
            return Err(
                if status == StatusCode::BAD_REQUEST || status == StatusCode::UNAUTHORIZED {
                    Error::CredentialsRejected {
                        status: status.as_u16(),
                        message,
                    }
                } else {
                    Error::Provider {
                        status: status.as_u16(),
                        message,
                    }
                },
            );
        }

        let TokenResponse { access_token } =
            serde_json::from_slice(&body).map_err(|e| Error::Decode(Box::new(e)))?;
        state.token = Some(access_token.clone());
        state.generation += 1;
        tracing::info!(
            generation = state.generation,
            "obtained OpenSky access token"
        );
        Ok(AccessToken {
            value: access_token,
            generation: state.generation,
        })
    }
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: SecretString,
}

/// Keycloak's `error_description`, falling back to the raw body.
fn error_description(body: &[u8]) -> String {
    #[derive(Deserialize)]
    struct KeycloakError {
        error: Option<String>,
        error_description: Option<String>,
    }
    match serde_json::from_slice::<KeycloakError>(body) {
        Ok(KeycloakError {
            error_description: Some(description),
            ..
        }) => description,
        Ok(KeycloakError {
            error: Some(error), ..
        }) => error,
        _ => super::error::truncate(&String::from_utf8_lossy(body)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_output_never_contains_the_secret() {
        let credentials = Credentials::new("my-client", "hunter2-very-secret");
        let shown = format!("{credentials:?}");
        assert!(shown.contains("my-client"));
        assert!(!shown.contains("hunter2"));
    }
}
