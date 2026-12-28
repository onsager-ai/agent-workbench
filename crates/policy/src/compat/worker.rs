use crate::{
    builtins::Check,
    engine::{resolve, Effect, Finding},
};
use serde_json::Value;

#[derive(Clone, Copy)]
pub enum ModelConsumer {
    HookDispatch,
    OneShot,
}

#[derive(Default)]
pub struct TierMatch<'a> {
    pub tier: Option<(&'a str, &'a Value)>,
    pub mismatch: bool,
}

fn tier_field<'a>(tier: &'a Value, key: &str, consumer: ModelConsumer) -> Option<&'a str> {
    let value = tier[key].as_str()?;
    match consumer {
        ModelConsumer::HookDispatch => (!value.trim().is_empty()).then_some(value),
        ModelConsumer::OneShot => (key != "provider" || !value.is_empty()).then_some(value),
    }
}

/// Exact provider routes never fall back to a provider-less tier. Legacy
/// consumers retain their original normalization for provider-less models.
pub fn match_worker_tier<'a>(
    config: &'a Value,
    model: Option<&str>,
    provider: Option<&str>,
    driver: Option<&str>,
    consumer: ModelConsumer,
) -> TierMatch<'a> {
    let Some(tiers) = config["tiers"].as_object() else {
        return TierMatch::default();
    };
    let field = |tier: &'a Value, key| tier_field(tier, key, consumer);
    let provider = match consumer {
        ModelConsumer::HookDispatch => provider,
        ModelConsumer::OneShot => provider.filter(|provider| !provider.is_empty()),
    };
    let matches_provider = |key| {
        tiers
            .values()
            .any(|tier| field(tier, "provider") == Some(key))
    };
    if provider.is_some_and(matches_provider) {
        let tier = tiers
            .iter()
            .find(|(_, tier)| {
                field(tier, "provider") == provider
                    && model.is_some()
                    && field(tier, "model") == model
            })
            .map(|(name, tier)| (name.as_str(), tier));
        return TierMatch {
            tier,
            mismatch: tier.is_none(),
        };
    }
    if driver.is_some_and(matches_provider)
        || (provider.is_none()
            && model.is_some()
            && tiers
                .values()
                .any(|tier| field(tier, "provider").is_some() && field(tier, "model") == model))
    {
        return TierMatch {
            tier: None,
            mismatch: true,
        };
    }
    let tier = model.and_then(|model| {
        let full = model
            .rsplit_once('[')
            .filter(|(_, marker)| {
                let Some(marker) = marker.strip_suffix(']') else {
                    return false;
                };
                matches!(consumer, ModelConsumer::HookDispatch) || !marker.contains(']')
            })
            .map_or(model, |(full, _)| full);
        let short = full.rsplit('/').next().unwrap_or(full);
        tiers
            .iter()
            .find(|(name, tier)| {
                let route = field(tier, "claude_route").map(|value| match consumer {
                    ModelConsumer::HookDispatch => value.trim(),
                    ModelConsumer::OneShot => value,
                });
                field(tier, "provider").is_none()
                    && (name.as_str() == full
                        || [field(tier, "model"), route]
                            .into_iter()
                            .flatten()
                            .any(|value| value == full || value == short))
            })
            .map(|(name, tier)| (name.as_str(), tier))
    });
    TierMatch {
        tier,
        mismatch: false,
    }
}

/// Select the bundle's first matching path. The adapter supplies path matching
/// against its native filesystem.
pub fn selected_worker_config(
    bundle: &Value,
    mut matches_path: impl FnMut(&str) -> bool,
) -> Option<&Value> {
    let profile = bundle["select"]
        .as_array()?
        .iter()
        .find(|rule| rule["path"].as_str().is_some_and(&mut matches_path))
        .and_then(|rule| rule["profile"].as_str())
        .or_else(|| bundle["profile"].as_str());
    Some(match profile {
        Some(name) => &bundle["profiles"][name],
        None => &bundle["base"],
    })
}

pub fn valid_one_shot_id(id: &str) -> bool {
    id.len() <= 64
        && id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub fn valid_one_shot_host(host: &str) -> bool {
    host.len() <= 63
        && host
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && host
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub const NO_ACTIVE_ONE_SHOT: &str = "no active job for this host and T3 Worker";
const INVALID_THERMAL_HOSTS: &str = "missing or invalid policy.one_shot_thermal_hosts in workers.json; confirm host enrollment in workers.yml and run awb install before retrying";

pub fn registered_one_shot<'a>(policy: &'a Value, id: &str) -> Option<&'a Value> {
    let mut entries = policy["one_shot_jobs"]
        .as_array()?
        .iter()
        .filter(|entry| entry["id"].as_str() == Some(id));
    let job = entries.next()?;
    entries.next().is_none().then_some(job)
}

pub fn one_shot_thermal_required(policy: &Value, host: &str) -> Result<bool, &'static str> {
    let hosts = policy["one_shot_thermal_hosts"]
        .as_array()
        .filter(|hosts| {
            hosts
                .iter()
                .all(|name| name.as_str().is_some_and(valid_one_shot_host))
        })
        .ok_or(INVALID_THERMAL_HOSTS)?;
    Ok(hosts.iter().any(|name| name.as_str() == Some(host)))
}

pub fn one_shot_host_active(
    expected_host: &str,
    actual_host: &str,
    expires: i64,
    now: i64,
) -> bool {
    expected_host == actual_host && expires > now
}

pub struct OneShotWorker<'a> {
    pub relationship: Option<&'a str>,
    pub parent: Option<&'a str>,
    pub provider: Option<&'a str>,
    pub model: Option<&'a str>,
}

/// Authorize direct admission from observed lineage and the selected Worker
/// config. Missing evidence fails closed.
pub fn one_shot_worker_decision<'a>(
    expected_parent: &str,
    worker: OneShotWorker<'_>,
    config: impl FnOnce() -> Option<&'a Value>,
) -> Finding {
    let usable_model = worker.model.filter(|model| !model.trim().is_empty());
    let verified = worker.relationship == Some("subagent")
        && worker.parent == Some(expected_parent)
        && usable_model.is_some()
        && config().is_some_and(|config| {
            match_worker_tier(
                config,
                usable_model,
                worker.provider,
                None,
                ModelConsumer::OneShot,
            )
            .tier
            .is_some_and(|(_, tier)| {
                tier.is_object()
                    && tier
                        .get("access")
                        .is_none_or(|access| access.as_str() == Some("write"))
            })
        });
    one_shot_authorization(verified, NO_ACTIVE_ONE_SHOT)
}

/// Revalidate the exact installed job and thermal stage immediately before
/// entering the native execution path.
pub fn recheck_one_shot(
    policy: &Value,
    id: &str,
    job: &Value,
    host: &str,
    thermal_phase: bool,
) -> Result<(), String> {
    let verified = registered_one_shot(policy, id) == Some(job)
        && one_shot_thermal_required(policy, host)? == thermal_phase;
    let result = one_shot_authorization(verified, "registered job is no longer authorized");
    if result.effect == Effect::Allow {
        Ok(())
    } else {
        Err(result.reason)
    }
}

fn one_shot_authorization(verified: bool, denied_reason: &str) -> Finding {
    let check = Check::OneShotJob;
    let finding = if verified {
        Finding {
            source: check.rule().id.into(),
            effect: Effect::Allow,
            reason: "one-shot registration verified".into(),
        }
    } else {
        check.finding(denied_reason)
    };
    resolve(Effect::Deny, &[finding])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_provider_route_and_legacy_fallback_remain_distinct() {
        let config = json!({"tiers":{
            "provider":{"provider":"codex","model":"writer"},
            "legacy":{"model":"writer"}
        }});
        let matched = |model, provider, driver, consumer| {
            match_worker_tier(&config, Some(model), provider, driver, consumer)
        };
        for consumer in [ModelConsumer::HookDispatch, ModelConsumer::OneShot] {
            assert_eq!(
                matched("writer", Some("codex"), None, consumer)
                    .tier
                    .unwrap()
                    .0,
                "provider"
            );
            assert!(matched("writer[high]", Some("codex"), None, consumer).mismatch);
            assert!(matched("writer", None, None, consumer).mismatch);
            assert_eq!(
                matched("gateway/writer[high]", None, None, consumer)
                    .tier
                    .unwrap()
                    .0,
                "legacy"
            );
        }
        assert!(
            matched(
                "gateway/writer[high]",
                None,
                Some("codex"),
                ModelConsumer::HookDispatch
            )
            .mismatch
        );
        assert!(matched(
            "gateway/writer[bad]suffix]",
            None,
            None,
            ModelConsumer::OneShot
        )
        .tier
        .is_none());
    }
}
