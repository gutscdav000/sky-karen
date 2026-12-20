//! The tracer provider and its OTLP/HTTP exporter.

use std::collections::HashMap;
use std::fmt;
use std::time::Duration;

use async_trait::async_trait;
use opentelemetry::KeyValue;
use opentelemetry::trace::TracerProvider as _;
use opentelemetry_http::{Bytes, HttpClient, HttpError, Request, Response};
use opentelemetry_otlp::{Protocol, SpanExporter, WithExportConfig, WithHttpConfig};
use opentelemetry_sdk::Resource;
use opentelemetry_sdk::trace::{Sampler, SdkTracer, SdkTracerProvider};
use secrecy::{ExposeSecret, SecretString};
use thiserror::Error;
use tokio::runtime::Handle;
use tracing::Subscriber;
use tracing_subscriber::Layer;
use tracing_subscriber::filter::Targets;
use tracing_subscriber::registry::LookupSpan;
use url::Url;

/// The `service.name` of every span the server exports.
const SERVICE_NAME: &str = "sky-karen-server";

/// How long one export request may take.
const EXPORT_TIMEOUT: Duration = Duration::from_secs(10);

/// Where and how to export spans.
#[derive(Clone)]
pub struct ExportSettings {
    /// The OTLP/HTTP base URL, such as
    /// `https://otlp-gateway-prod-us-east-2.grafana.net/otlp`. Spans go to
    /// `<endpoint>/v1/traces`.
    pub endpoint: Url,
    /// Headers sent with every export, such as `Authorization`. Secret.
    pub headers: Vec<(String, SecretString)>,
    /// The share of new traces the server keeps, from 0 to 1. A trace the
    /// browser started keeps the browser's decision.
    pub sample_ratio: f64,
}

impl ExportSettings {
    /// `<endpoint>/v1/traces`.
    #[must_use]
    pub fn traces_url(&self) -> String {
        format!("{}/v1/traces", self.endpoint.as_str().trim_end_matches('/'))
    }
}

impl fmt::Debug for ExportSettings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let names: Vec<&str> = self.headers.iter().map(|(name, _)| name.as_str()).collect();
        f.debug_struct("ExportSettings")
            .field("endpoint", &self.endpoint.as_str())
            .field("headers", &names)
            .field("sample_ratio", &self.sample_ratio)
            .finish()
    }
}

/// Why the exporter could not be built.
#[derive(Debug, Error)]
pub enum ExportError {
    /// The HTTP client could not be built.
    #[error("could not build the OTLP HTTP client")]
    Client(#[from] reqwest::Error),
    /// The OTLP exporter rejected its settings.
    #[error("could not build the OTLP span exporter")]
    Exporter(#[from] opentelemetry_otlp::ExporterBuildError),
}

/// A running tracer provider. Shut it down before the process exits, so the
/// spans still queued are sent.
#[derive(Debug)]
pub struct Telemetry {
    provider: SdkTracerProvider,
    tracer: SdkTracer,
}

impl Telemetry {
    /// Starts a provider that batches spans and sends them to
    /// `settings.endpoint`.
    ///
    /// The batch processor exports from its own thread. Its HTTP requests
    /// run on `runtime`, through the crate's own `reqwest`.
    ///
    /// # Errors
    ///
    /// [`ExportError`] if the HTTP client or the exporter cannot be built.
    pub fn start(settings: &ExportSettings, runtime: Handle) -> Result<Self, ExportError> {
        let client = TokioHttpClient {
            client: reqwest::Client::builder().timeout(EXPORT_TIMEOUT).build()?,
            runtime,
        };
        let headers: HashMap<String, String> = settings
            .headers
            .iter()
            .map(|(name, value)| (name.clone(), value.expose_secret().to_owned()))
            .collect();
        let exporter = SpanExporter::builder()
            .with_http()
            .with_http_client(client)
            .with_protocol(Protocol::HttpBinary)
            .with_endpoint(settings.traces_url())
            .with_headers(headers)
            .build()?;
        let provider = SdkTracerProvider::builder()
            .with_batch_exporter(exporter)
            .with_sampler(Sampler::ParentBased(Box::new(Sampler::TraceIdRatioBased(
                settings.sample_ratio,
            ))))
            .with_resource(
                Resource::builder()
                    .with_service_name(SERVICE_NAME)
                    .with_attribute(KeyValue::new("service.version", env!("CARGO_PKG_VERSION")))
                    .build(),
            )
            .build();
        let tracer = provider.tracer("sky-karen");
        Ok(Self { provider, tracer })
    }

    /// The `tracing` layer that turns this crate's spans into OpenTelemetry
    /// spans. It keeps only the crate's own spans at info level and above:
    /// not the HTTP client's, and so never the exporter's own requests.
    #[must_use]
    pub fn layer<S>(&self) -> impl Layer<S> + use<S>
    where
        S: Subscriber + for<'span> LookupSpan<'span>,
    {
        tracing_opentelemetry::layer()
            .with_tracer(self.tracer.clone())
            .with_filter(Targets::new().with_target("sky_karen", tracing::Level::INFO))
    }

    /// Sends the queued spans and stops the provider. Blocks until the
    /// export finishes, so call it outside the async runtime's worker
    /// threads, for example in `spawn_blocking`.
    pub fn shutdown(self) {
        if let Err(error) = self.provider.shutdown() {
            tracing::warn!(%error, "OpenTelemetry shutdown failed; some spans may be lost");
        }
    }
}

/// An OTLP HTTP client on the tokio runtime, with the crate's `reqwest`.
///
/// The SDK's batch processor drives exports with a blocking executor on its
/// own thread, where `reqwest` has no runtime. Each request is therefore
/// spawned onto `runtime` and awaited from there.
#[derive(Debug, Clone)]
struct TokioHttpClient {
    client: reqwest::Client,
    runtime: Handle,
}

#[async_trait]
impl HttpClient for TokioHttpClient {
    async fn send_bytes(&self, request: Request<Bytes>) -> Result<Response<Bytes>, HttpError> {
        let client = self.client.clone();
        let sent = self.runtime.spawn(async move {
            let response = client.execute(reqwest::Request::try_from(request)?).await?;
            let mut builder = Response::builder().status(response.status());
            if let Some(headers) = builder.headers_mut() {
                headers.extend(response.headers().clone());
            }
            let body = response.bytes().await?;
            Ok::<_, HttpError>(builder.body(body)?)
        });
        sent.await?
    }
}
