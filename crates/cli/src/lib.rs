//! Consumption of authenticated advisory policy publications.

use policy::{Finding, Observation, Policy, Sources};
use serde::{Deserialize, Serialize};
use time::{OffsetDateTime, UtcOffset};

mod advisory;
mod managed;

pub use advisory::run as run_policy;
pub use managed::run_managed;

/// A complete revision supplied by the caller's authenticated publication channel.
/// Deserialization validates the shape. Authentication and approval are caller obligations.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Publication {
    pub scope: String,
    pub revision: u64,
    pub base: u64,
    #[serde(with = "time::serde::rfc3339")]
    pub published_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    pub effective_at: OffsetDateTime,
    #[serde(rename = "agents", deserialize_with = "Policy::from_agents")]
    pub policy: Policy,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub scope: String,
    pub revision: u64,
    #[serde(with = "time::serde::rfc3339")]
    pub applied_at: OffsetDateTime,
    pub result: &'static str,
}

#[derive(Serialize)]
pub struct Applied {
    pub receipt: Receipt,
    pub findings: Vec<Finding>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Loaded {
    revision: u64,
    base: u64,
    #[serde(with = "time::serde::rfc3339")]
    published_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    effective_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    applied_at: OffsetDateTime,
    policy: Policy,
}

/// One consumer per authenticated target, with its trusted scope, role, and fact names.
/// The caller owns the authentication, observation access, and lifetime of this state.
pub struct ManagedConsumer {
    scope: String,
    role: String,
    sources: Sources,
    loaded: Option<Loaded>,
}

impl ManagedConsumer {
    pub fn new(scope: String, role: String, sources: Sources) -> Self {
        Self {
            scope,
            role,
            sources,
            loaded: None,
        }
    }

    /// When offline, report the last loaded revision as stale for display only.
    pub fn stale_revision(&self) -> Option<u64> {
        self.loaded.as_ref().map(|loaded| loaded.revision)
    }

    /// Load the latest approved publication authenticated by the caller and evaluate
    /// observations the target is already authorized to see. Pass the current clock.
    /// Each revision follows its publishing base, while a consumer may skip revisions.
    pub fn load_authenticated(
        &mut self,
        publication: &Publication,
        now: OffsetDateTime,
        observations: &[Observation],
        denied: &[String],
    ) -> Result<Applied, String> {
        if self.scope.trim().is_empty() || publication.scope != self.scope {
            return Err("publication scope must match the authenticated target scope".to_owned());
        }
        if publication.base >= publication.revision {
            return Err("publication must advance its base".to_owned());
        }
        if now < publication.published_at.max(publication.effective_at) {
            return Err("publication is not yet effective".to_owned());
        }

        let loaded = self.loaded.as_ref();
        if loaded.is_some_and(|loaded| publication.revision < loaded.revision) {
            return Err("publication revision is older than the loaded revision".to_owned());
        }

        publication.policy.check_visibility(&self.role, denied)?;
        let applied_at = match loaded.filter(|loaded| loaded.revision == publication.revision) {
            Some(loaded) => {
                if loaded.base != publication.base
                    || loaded.published_at != publication.published_at
                    || loaded.effective_at != publication.effective_at
                    || loaded.policy != publication.policy
                {
                    return Err("publication conflicts with the loaded revision".to_owned());
                }
                loaded.applied_at
            }
            None if loaded.is_some_and(|old| publication.base < old.revision) => {
                return Err("publication based on an obsolete revision".into());
            }
            None => now.to_offset(UtcOffset::UTC),
        };

        let findings =
            policy::evaluate(&publication.policy, &self.sources, &self.role, observations)?;
        self.loaded = Some(Loaded {
            revision: publication.revision,
            base: publication.base,
            published_at: publication.published_at,
            effective_at: publication.effective_at,
            applied_at,
            policy: publication.policy.clone(),
        });

        Ok(Applied {
            receipt: Receipt {
                scope: self.scope.clone(),
                revision: publication.revision,
                applied_at,
                result: "applied",
            },
            findings,
        })
    }
}
