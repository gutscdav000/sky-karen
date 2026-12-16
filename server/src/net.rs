//! Network types shared by the provider clients.

use std::fmt;

use url::Url;

/// An http or https URL that request paths are appended to.
///
/// The path always ends in `/`, so [`BaseUrl::join`] appends a relative path
/// instead of replacing the last segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaseUrl(Url);

/// Why a value is not a [`BaseUrl`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum BaseUrlError {
    /// The value is not an absolute URL.
    #[error("invalid URL: {0}")]
    Invalid(#[from] url::ParseError),

    /// The URL's scheme is not http or https.
    #[error("expected an http or https URL, got scheme {0:?}")]
    Scheme(String),
}

impl BaseUrl {
    /// Parses an absolute http or https URL and adds a trailing `/` to its
    /// path if it has none.
    ///
    /// # Errors
    /// [`BaseUrlError::Invalid`] if `value` is not an absolute URL, and
    /// [`BaseUrlError::Scheme`] if its scheme is not http or https.
    pub fn parse(value: &str) -> Result<Self, BaseUrlError> {
        let mut url = Url::parse(value)?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(BaseUrlError::Scheme(url.scheme().to_owned()));
        }
        if !url.path().ends_with('/') {
            let path = format!("{}/", url.path());
            url.set_path(&path);
        }
        Ok(Self(url))
    }

    /// The URL itself.
    #[must_use]
    pub fn as_url(&self) -> &Url {
        &self.0
    }

    /// The URL of `path`, relative to this base.
    ///
    /// # Errors
    /// [`url::ParseError`] if `path` cannot be resolved against the base.
    pub fn join(&self, path: &str) -> Result<Url, url::ParseError> {
        self.0.join(path)
    }
}

impl fmt::Display for BaseUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.0, f)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_trailing_slash_is_added_so_join_appends() {
        let base = BaseUrl::parse("http://localhost:8080/api").unwrap();
        assert_eq!(base.as_url().as_str(), "http://localhost:8080/api/");
        assert_eq!(
            base.join("1/trace/full/ad53ce").unwrap().as_str(),
            "http://localhost:8080/api/1/trace/full/ad53ce"
        );
    }

    #[test]
    fn a_url_that_ends_in_a_slash_is_unchanged() {
        let base = BaseUrl::parse("https://api.adsb.lol/").unwrap();
        assert_eq!(base.to_string(), "https://api.adsb.lol/");
    }

    #[test]
    fn schemes_other_than_http_are_rejected() {
        assert_eq!(
            BaseUrl::parse("ftp://api.adsb.lol/"),
            Err(BaseUrlError::Scheme("ftp".to_owned()))
        );
    }

    #[test]
    fn a_value_that_is_not_a_url_is_rejected() {
        assert!(matches!(
            BaseUrl::parse("api.adsb.lol"),
            Err(BaseUrlError::Invalid(_))
        ));
    }
}
