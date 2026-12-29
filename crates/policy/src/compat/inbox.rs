use serde_json::Value;

pub fn valid_configured_address(environment: &str, thread: &str) -> bool {
    fn token(value: &str) -> bool {
        !value.is_empty()
            && !value
                .chars()
                .any(|c| c.is_whitespace() || c <= '\u{1f}' || c == '\u{7f}')
    }
    token(environment) && token(thread) && !thread.starts_with('-')
}

pub fn valid_chief_route_id(value: &str) -> bool {
    let simple = |c: u8| c.is_ascii_alphanumeric() || matches!(c, b'_' | b':');
    value.len() <= 256
        && value.bytes().next().is_some_and(simple)
        && value.bytes().all(|c| simple(c) || matches!(c, b'.' | b'-'))
}

fn address(value: &Value) -> Option<(&str, &str)> {
    if value.as_object()?.len() != 2 {
        return None;
    }
    let environment = value["environment"].as_str()?;
    let thread = value["thread"].as_str()?;
    valid_configured_address(environment, thread).then_some((environment, thread))
}

/// Report the compiled advisory mode. Malformed compiled state is reported
/// by inventory as unknown.
pub fn compiled_inbox_mode(policy: &Value) -> Result<&'static str, &'static str> {
    let policy = policy
        .as_object()
        .ok_or("Compiled workers.json has no valid base policy.")?;
    let chief = policy
        .get("chief_pm")
        .map(|value| {
            address(value).ok_or(
                "Compiled workers.json has an invalid inbox destination in base.policy.chief_pm.",
            )
        })
        .transpose()?;
    if let Some(intake) = policy
        .get("inbox_intake")
        .filter(|value| value.as_bool() != Some(false))
    {
        if intake
            .as_object()
            .is_none_or(|map| map.len() != 1 || !map.contains_key("coordinator"))
        {
            return Err("Compiled workers.json has an invalid base.policy.inbox_intake shape.");
        }
        let coordinator = address(&intake["coordinator"])
            .ok_or("Compiled workers.json has an invalid inbox destination in base.policy.inbox_intake.coordinator.")?;
        let chief =
            chief.ok_or("Compiled workers.json enables inbox intake without a Chief address.")?;
        if chief == coordinator {
            return Err(
                "Compiled workers.json uses the same address for the Chief and Coordinator.",
            );
        }
    }
    Ok(if chief.is_some() {
        "advisory"
    } else {
        "inactive"
    })
}

pub const CHIEF_FAILOVER_PREFIX: &str = "AWB Chief failover: ";

fn contains_line_break_or_control(value: &str) -> bool {
    value
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
}

pub fn valid_failover_reason(reason: &str) -> bool {
    !reason.is_empty()
        && reason.trim() == reason
        && reason.chars().count() <= 300
        && !contains_line_break_or_control(reason)
}

#[derive(Clone, Copy)]
pub struct EscalationRoute<'a> {
    chief: bool,
    pub failover_reason: Option<&'a str>,
}

/// Resolve the formatter's route choice. The sending harness checks delivery
/// authority and records any required failover audit.
pub fn escalation_route<'a>(
    target: Option<&str>,
    failover: bool,
    reason: Option<&'a str>,
) -> Result<EscalationRoute<'a>, &'static str> {
    if target.is_some_and(|value| value != "chief") {
        return Err("--to must be chief");
    }
    let chief = target == Some("chief");
    let failover_reason = if failover {
        Some(
            reason
                .filter(|reason| chief && !contains_line_break_or_control(reason))
                .map(str::trim)
                .filter(|reason| valid_failover_reason(reason))
                .ok_or(
                    "--failover requires --to chief and a single-line --reason of 1–300 characters",
                )?,
        )
    } else {
        if reason.is_some() {
            return Err("--reason requires --failover");
        }
        None
    };
    Ok(EscalationRoute {
        chief,
        failover_reason,
    })
}

pub fn escalation_footer_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "decision" => Some("decision-request"),
        "blocker" => Some("blocked"),
        "alert" => Some("alert"),
        _ => None,
    }
}

pub struct EscalationDestination<'a> {
    pub environment: &'a str,
    pub thread: &'a str,
    pub recipient: &'static str,
}

/// A malformed enabled Coordinator route is an error. Explicit Chief
/// selection and disabled intake keep the legacy formatter routing.
pub fn escalation_destination<'a>(
    config: &'a Value,
    route: EscalationRoute<'_>,
) -> Result<EscalationDestination<'a>, String> {
    let policy = &config["base"]["policy"];
    let intake = &policy["inbox_intake"];
    let (value, key, recipient) = if !route.chief && !intake.is_null() && intake != false {
        (
            &intake["coordinator"],
            "policy.inbox_intake.coordinator",
            "Coordinator",
        )
    } else {
        (&policy["chief_pm"], "policy.chief_pm", "Chief PM")
    };
    let (environment, thread) = value["environment"]
        .as_str()
        .zip(value["thread"].as_str())
        .filter(|(environment, thread)| {
            valid_configured_address(environment, thread)
                && !environment.chars().any(char::is_control)
                && !thread.chars().any(char::is_control)
        })
        .ok_or_else(|| format!("{key} requires valid environment and thread IDs in installed workers.json; configure it and run awb install"))?;
    Ok(EscalationDestination {
        environment,
        thread,
        recipient,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn escalation_honors_explicit_chief_and_fails_closed_for_invalid_enabled_intake() {
        let default = escalation_route(None, false, None).unwrap();
        let failover = escalation_route(Some("chief"), true, Some("  route unavailable ")).unwrap();
        assert_eq!(failover.failover_reason, Some("route unavailable"));
        assert!(escalation_route(None, true, Some("route unavailable")).is_err());
        assert!(escalation_route(Some("chief"), true, Some("route unavailable\u{2028}")).is_err());
        let mut config = json!({"base":{"policy":{
            "chief_pm":{"environment":"a","thread":"chief"},
            "inbox_intake":{"coordinator":{"environment":"b","thread":"coordinator"}}
        }}});
        assert_eq!(
            escalation_destination(&config, default).unwrap().thread,
            "coordinator"
        );
        assert_eq!(
            escalation_destination(&config, failover).unwrap().thread,
            "chief"
        );
        config["base"]["policy"]["inbox_intake"]["coordinator"] = Value::Null;
        assert!(escalation_destination(&config, default).is_err());
        config["base"]["policy"]["inbox_intake"] = Value::Bool(false);
        assert_eq!(
            escalation_destination(&config, default).unwrap().thread,
            "chief"
        );
    }
}
