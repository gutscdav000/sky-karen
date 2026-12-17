//! Live tracking: deciding what to fetch from OpenSky, and when.
//!
//! - [`governor`] holds the pure polling decisions: which `/states/all` query
//!   to send next, so that polling follows viewer demand and stays inside the
//!   daily credit budget.

pub mod governor;
