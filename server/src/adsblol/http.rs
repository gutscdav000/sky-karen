//! GET and POST requests to the ADSB.lol API, with the optional API key.
//!
//! This layer only knows about the key. It turns 401 into
//! [`Error::InvalidApiKey`]; every other status goes back to the caller as is.

use std::fmt;
use std::time::Duration;

use reqwest::header::{CONTENT_TYPE, HeaderValue};
use reqwest::{Response, StatusCode};

use super::error::Error;
use crate::net::BaseUrl;

const API_KEY_HEADER: &str = "x-api-key";

/// An ADSB.lol API key. Its value never appears in `Debug` output.
#[derive(Clone)]
pub struct ApiKey(HeaderValue);

/// The value cannot be an ADSB.lol API key. The message never contains the
/// value.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("the API key is empty or has characters that an HTTP header cannot hold")]
pub struct InvalidApiKeyFormat;

impl ApiKey {
    /// Checks that `value` can be sent as the `x-api-key` header.
    ///
    /// # Errors
    /// [`InvalidApiKeyFormat`] if `value` is empty or has characters that are
    /// not allowed in an HTTP header value, such as a line break.
    pub fn parse(value: &str) -> Result<Self, InvalidApiKeyFormat> {
        if value.is_empty() {
            return Err(InvalidApiKeyFormat);
        }
        let mut header = HeaderValue::from_str(value).map_err(|_| InvalidApiKeyFormat)?;
        header.set_sensitive(true);
        Ok(Self(header))
    }
}

impl fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ApiKey([redacted])")
    }
}

pub(super) struct Http {
    client: reqwest::Client,
    base_url: BaseUrl,
    api_key: Option<ApiKey>,
}

impl Http {
    pub(super) fn new(client: reqwest::Client, base_url: BaseUrl, api_key: Option<ApiKey>) -> Self {
        Self {
            client,
            base_url,
            api_key,
        }
    }

    pub(super) fn base_url(&self) -> &BaseUrl {
        &self.base_url
    }

    pub(super) fn has_api_key(&self) -> bool {
        self.api_key.is_some()
    }

    /// GETs `path`, with the API key if there is one.
    ///
    /// # Errors
    /// [`Error::InvalidApiKey`] on 401, [`Error::Transport`] if the request
    /// did not complete, and [`Error::Configuration`] if `path` does not
    /// resolve against the base URL.
    pub(super) async fn get(&self, path: &str) -> Result<Response, Error> {
        let request = self.client.get(self.url(path)?);
        self.send(request).await
    }

    /// POSTs `body` as JSON to `path`, with the API key if there is one, and
    /// gives up after `timeout` instead of the client's default.
    ///
    /// # Errors
    /// The same as [`Http::get`].
    pub(super) async fn post_json(
        &self,
        path: &str,
        body: Vec<u8>,
        timeout: Duration,
    ) -> Result<Response, Error> {
        let request = self
            .client
            .post(self.url(path)?)
            .header(CONTENT_TYPE, "application/json")
            .timeout(timeout)
            .body(body);
        self.send(request).await
    }

    fn url(&self, path: &str) -> Result<url::Url, Error> {
        self.base_url
            .join(path)
            .map_err(|e| Error::Configuration(e.to_string()))
    }

    async fn send(&self, mut request: reqwest::RequestBuilder) -> Result<Response, Error> {
        if let Some(key) = &self.api_key {
            request = request.header(API_KEY_HEADER, key.0.clone());
        }
        let response = request
            .send()
            .await
            .map_err(|e| Error::Transport(Box::new(e)))?;
        if response.status() == StatusCode::UNAUTHORIZED {
            return Err(Error::InvalidApiKey);
        }
        Ok(response)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_key_is_accepted() {
        assert!(ApiKey::parse("adhoc-0123456789abcdef").is_ok());
    }

    #[test]
    fn a_key_that_cannot_be_a_header_is_rejected() {
        assert_eq!(ApiKey::parse("bad\nkey").unwrap_err(), InvalidApiKeyFormat);
        assert_eq!(ApiKey::parse("nul\0key").unwrap_err(), InvalidApiKeyFormat);
    }

    #[test]
    fn an_empty_key_is_rejected() {
        assert_eq!(ApiKey::parse("").unwrap_err(), InvalidApiKeyFormat);
    }

    #[test]
    fn debug_output_hides_the_key() {
        let key = ApiKey::parse("very-secret-key").unwrap();
        assert!(!format!("{key:?}").contains("very-secret"));
    }
}
