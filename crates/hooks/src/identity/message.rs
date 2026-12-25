use super::{
    advice, block, field, has, nonblank, receipt_number, rows, Context, Effects, Findings,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};

const KINDS: [&str; 15] = [
    "request",
    "result",
    "plan",
    "status",
    "decision-request",
    "blocked",
    "alert",
    "task",
    "review",
    "decision",
    "review-request",
    "handover",
    "eta",
    "progress",
    "ack",
];
const INBOX_KINDS: &[&str] = &[
    "decision-request",
    "blocked",
    "alert",
    "result",
    "status",
    "eta",
    "progress",
    "ack",
    "other",
];
const ROUTINE_INBOX_REASON: &str =
    "Record routine status, ETAs, progress, and acknowledgments in your Ostrom lane record.";
const CHECKPOINT_INBOX_REASON: &str =
    "Record routine results and acknowledgments with `ostrom checkpoint add`.";

pub(super) struct Footer<'a> {
    pub kind: Option<&'a str>,
    pub re: Option<&'a str>,
    eta: Option<&'a str>,
    repeated_eta: bool,
    final_footer: bool,
    valid: bool,
    body: &'a str,
    suffix: &'a str,
    goal: Option<&'a str>,
}

fn footer(message: &str, enrolled: bool) -> Option<Footer<'_>> {
    let mut offset = 0;
    let mut found = None;
    let mut count = 0;
    for line in message.split_inclusive('\n') {
        let candidate = if enrolled {
            line.trim_start_matches([' ', '\t'])
        } else {
            line
        };
        if let Some(rest) = candidate.strip_prefix("-- WB_MSG").filter(|rest| {
            !rest
                .as_bytes()
                .first()
                .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
        }) {
            found = Some((offset, line.len(), candidate, rest));
            count += 1;
        }
        offset += line.len();
    }
    let (start, length, line, rest) = found?;
    let body = &message[..start];
    let mut result = Footer {
        kind: None,
        re: None,
        eta: None,
        repeated_eta: false,
        body,
        suffix: &message[start + length - (line.ends_with('\n') as usize)..],
        goal: None,
        final_footer: false,
        valid: false,
    };
    let mut valid = line.starts_with("-- WB_MSG")
        && message[start..].starts_with("-- WB_MSG")
        && rest.starts_with([' ', '\t']);
    let mut duplicate = false;
    let mut keys = std::collections::BTreeSet::new();
    for token in rest.split_ascii_whitespace() {
        let Some((key, value)) = token.split_once('=') else {
            valid = false;
            continue;
        };
        if !keys.insert(key) {
            if key == "eta" {
                result.repeated_eta = true;
            } else {
                valid = false;
                duplicate |= matches!(key, "kind" | "id" | "re");
            }
        }
        if !matches!(
            key,
            "kind" | "re" | "id" | "from" | "sent" | "eta" | "goal" | "sig_v" | "kid" | "sig"
        ) || (value.is_empty() && !matches!(key, "kind" | "eta"))
            || value.chars().any(char::is_whitespace)
        {
            valid = false;
        }
        match key {
            "kind" => result.kind = nonblank(value),
            "re" => result.re = nonblank(value),
            "eta" => result.eta = Some(value),
            "goal" => result.goal = nonblank(value),
            _ => {}
        }
    }
    result.final_footer = count == 1
        && !duplicate
        && nonblank(body).is_some()
        && nonblank(&message[start + length..]).is_none();
    result.valid = valid
        && result.final_footer
        && result.kind.is_some_and(|kind| KINDS.contains(&kind))
        && result
            .re
            .is_some_and(|re| re == "none" || valid_receipt(re));
    Some(result)
}

fn valid_receipt(id: &str) -> bool {
    id.rsplit_once(':').is_some_and(|(prefix, number)| {
        (1..=8).contains(&prefix.len())
            && prefix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'-'))
            && receipt_number(number)
    })
}

fn address(address: &Value, target: Option<&str>, environment: Option<&str>) -> bool {
    target.is_some()
        && environment.is_some()
        && field(address, "thread") == target
        && field(address, "environment") == environment
}

fn eta_valid(text: &str) -> bool {
    text.len() == 17 && text.ends_with('Z') && super::parse_timestamp(text).is_some()
}

fn eta<'a>(parsed: &Footer<'a>, can_infer: bool) -> (Option<&'a str>, bool) {
    if let Some(candidate) = parsed.eta {
        let valid = !parsed.repeated_eta && eta_valid(candidate);
        return (valid.then_some(candidate), !valid);
    }
    if parsed.kind == Some("plan") {
        return (None, true);
    }
    if can_infer
        && matches!(parsed.kind, Some("status" | "result"))
        && parsed.re.is_some_and(|re| re != "none")
    {
        let bytes = parsed.body.as_bytes();
        let mut candidates = bytes.windows(3).enumerate().filter_map(|(index, word)| {
            if !word.eq_ignore_ascii_case(b"ETA")
                || index.checked_sub(1).is_some_and(|previous| {
                    bytes[previous].is_ascii_alphanumeric() || bytes[previous] == b'_'
                })
            {
                return None;
            }
            let text = parsed.body[index + 3..]
                .trim_start_matches([' ', '\t'])
                .strip_prefix(':')?
                .trim_start_matches([' ', '\t']);
            Some(
                text.split(char::is_whitespace)
                    .next()
                    .unwrap_or("")
                    .trim_end_matches(['.', ',', ';', '!', '?']),
            )
        });
        if let Some(candidate) = candidates.next() {
            let valid = eta_valid(candidate) && candidates.next().is_none();
            return (valid.then_some(candidate), !valid);
        }
    }
    (None, false)
}

fn refers_to(thread: &str, receipt: &str) -> bool {
    let index = thread
        .char_indices()
        .rev()
        .nth(7)
        .map_or(0, |(index, _)| index);
    receipt
        .strip_prefix(&thread[index..])
        .and_then(|receipt| receipt.strip_prefix(':'))
        .is_some_and(receipt_number)
}

pub(super) fn chief_admits(
    thread: &str,
    parsed: Option<&Footer<'_>>,
    previous: &Value,
    eta: bool,
    status: bool,
) -> bool {
    let Some(parsed) = parsed.filter(|parsed| parsed.final_footer) else {
        return false;
    };
    if matches!(
        parsed.kind,
        Some("decision-request" | "blocked" | "alert" | "review" | "decision")
    ) {
        return true;
    }
    if !matches!(parsed.kind, Some("result")) && !(parsed.kind == Some("status") && status && eta) {
        return false;
    }
    parsed.re.is_some_and(|receipt| {
        refers_to(thread, receipt)
            || rows(previous).any(|row| {
                let since = field(row, "moved_at")
                    .and_then(super::parse_timestamp)
                    .map(|then| time::OffsetDateTime::now_utc() - then);
                since.is_some_and(|since| {
                    since >= time::Duration::ZERO && since <= time::Duration::days(30)
                }) && field(row, "thread").is_some_and(|thread| refers_to(thread, receipt))
            })
    })
}

fn routing_valid(routing: &Value) -> bool {
    let chief = &routing["chief"];
    let senders = &chief["allowed_senders"];
    let failover = &routing["failover"];
    let id_valid = |id: &str| {
        !id.is_empty()
            && id.len() <= 256
            && id
                .bytes()
                .next()
                .is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':'))
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_:.-".contains(&byte))
    };
    let mut seen = std::collections::BTreeSet::new();
    chief.as_object().is_some_and(|chief| chief.len() == 1)
        && senders.as_array().is_some_and(|senders| {
            senders.len() <= 32
                && senders.iter().all(|sender| {
                    sender.as_object().is_some_and(|sender| sender.len() == 2)
                        && sender["environment"]
                            .as_str()
                            .zip(sender["thread"].as_str())
                            .is_some_and(|pair| {
                                id_valid(pair.0) && id_valid(pair.1) && seen.insert(pair)
                            })
                })
        })
        && (!has(routing, "failover")
            || failover.is_array()
            || (failover.as_object().is_some_and(|obj| obj.len() == 1)
                && failover["audit"].is_boolean()))
}

pub(super) fn check(
    ctx: &Context<'_>,
    input: &Value,
    rewrite: bool,
    findings: &mut Findings,
    effects: &mut Effects,
) {
    if !input.is_object() {
        return;
    }
    let target = field(input, "threadId");
    let explicit = field(input, "environmentId");
    let environment = explicit.or(ctx.environment.as_deref());
    let ambient;
    let caller = if let Some(row) = ctx.caller.get() {
        (!ctx.native_worker || row.child()).then_some(row)
    } else if ctx.harness == "claude" && matches!(ctx.caller, super::state::Slot::Absent) {
        // Older Claude integrations project the ambient T3 message sender
        // without mapping the native session. Keep that fallback local to
        // messaging; it never grants Worker rights or Manager permissions.
        ambient = ctx.ambient_thread();
        ambient.get().filter(|row| {
            row.provider()
                .is_none_or(|provider| matches!(provider, "claude" | "claudeAgent"))
                && (!ctx.native_worker || row.child())
        })
    } else {
        None
    };
    let sending_worker = !ctx.manager || caller.is_some_and(super::state::Thread::child);
    let base = &ctx.base()["policy"];
    let chief = &base["chief_pm"];
    let coordinator = &base["inbox_intake"]["coordinator"];
    let to_chief = address(chief, target, environment);
    let to_coordinator = address(coordinator, target, environment);
    let queue_inbox = coordinator.is_object() && (to_chief || to_coordinator);
    let inherited_parent = ctx
        .caller
        .get()
        .filter(|row| ctx.native_worker && row.top())
        .map(|row| row.id.as_str());
    let parent_target = target.is_some()
        && (target == caller.and_then(super::state::Thread::parent) || target == inherited_parent)
        && (explicit.is_none() || explicit == ctx.environment.as_deref());
    let manager_target = parent_target
        || target.is_some_and(|target| {
            super::contains(&ctx.policy()["manager_threads"], target)
                || address(&ctx.policy()["chief_pm"], Some(target), environment)
        });
    let enrolled = !sending_worker
        && (ctx.harness != "claude" || caller.is_some_and(super::state::Thread::top));
    let message = input["message"].as_str().unwrap_or("");
    let parsed = footer(message, enrolled);
    let malformed = enrolled && !parsed.as_ref().is_some_and(|footer| footer.valid);
    if malformed {
        advice(
            findings,
            "wb-msg-footer",
            "Add one final WB_MSG footer with a defined kind and a valid re field.",
        );
    }
    let parsed = if malformed { None } else { parsed.as_ref() };

    let mut require_failover = false;
    let routing = &ctx.base()["routing"];
    if to_chief
        && ["chief", "failover"]
            .into_iter()
            .any(|key| has(routing, key) && !routing[key].is_array())
    {
        if !routing_valid(routing) {
            findings.push((
                "policy-error",
                "error",
                "The Chief inbox routing could not be verified.".into(),
            ));
        } else if !rows(&routing["chief"]["allowed_senders"]).any(|sender| {
            address(
                sender,
                caller.map(|row| row.id.as_str()),
                ctx.environment.as_deref(),
            )
        }) {
            let failover = message
                .split_once('\n')
                .and_then(|(first, _)| first.strip_prefix("AWB Chief failover: "))
                .is_some_and(|reason| {
                    nonblank(reason) == Some(reason)
                        && reason.chars().count() <= 300
                        && !reason
                            .chars()
                            .any(|ch| ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}'))
                })
                && routing["failover"]["audit"] == true
                && parsed.is_some_and(|footer| {
                    matches!(footer.kind, Some("decision-request" | "blocked" | "alert"))
                });
            if failover {
                require_failover = true;
            } else {
                advice(
                    findings,
                    "chief-routing",
                    "Send owner matters and blockers through the configured Coordinator.",
                );
            }
        }
    }
    let queue = queue_inbox && input["mode"] != "queue";
    if target.is_some() && input["mode"] != "queue" {
        if sending_worker && (queue_inbox || manager_target) {
            block(
                findings,
                "worker-send-mode",
                r#"Worker sends to a Manager must use mode: "queue" to preserve pending questions. Retry with mode: "queue"."#,
            );
            return;
        }
        if queue && !rewrite {
            block(
                findings,
                "chief-inbox",
                "Use queue mode for the Chief or Coordinator inbox.",
            );
            return;
        }
    }
    let worker_without_sender =
        ctx.native_worker && (caller.is_none() || ctx.environment.is_none());
    let (eta, eta_issue) = parsed.map_or((None, false), |footer| {
        self::eta(footer, !worker_without_sender)
    });
    if eta_issue {
        advice(
            findings,
            "wb-msg-footer",
            "Use one valid UTC ETA in YYYY-MM-DDTHH:MMZ format.",
        );
    }
    let kind = parsed.and_then(|footer| footer.kind);
    let routine = routine_intake(&base["rules"], queue_inbox, kind);
    let legacy = !to_chief
        || sending_worker
        || target.is_some_and(|target| {
            chief_admits(target, parsed, &Value::Null, eta.is_some(), !queue_inbox)
        });
    let result = !sending_worker && (to_chief || to_coordinator) && kind == Some("result");
    if let Some(reason) = routine {
        advice(findings, "chief-inbox", reason.to_owned());
    } else if (!legacy && !result)
        || (result && base["manager_result_checkpoint"] == "ostrom" && ostrom_available())
    {
        advice(findings, "chief-inbox", CHECKPOINT_INBOX_REASON);
    }
    super::roster::observe_chief(ctx, target, environment, parsed, eta.is_some(), legacy);
    if require_failover && (!rewrite || caller.is_none() || ctx.environment.is_none()) {
        block(
            findings,
            "chief-routing-failover",
            "Could not record the Chief PM failover audit event. Send through the Coordinator.",
        );
        return;
    }
    if !rewrite
        || findings.iter().any(|finding| finding.1 == "block")
        || !valid_send(input, enrolled)
    {
        return;
    }
    let mut updated = input.clone();
    if queue {
        updated["mode"] = json!("queue");
    }
    let default_request = !sending_worker && manager_target && !malformed;
    if worker_without_sender && parsed.is_some() {
        advice(findings, "wb-msg-footer", "");
    } else if parsed.is_some() || default_request {
        match stamp(ctx, caller, target.zip(environment), message, parsed, eta) {
            Ok((stamped, id)) => {
                updated["message"] = json!(stamped);
                if enrolled {
                    updated["clientRequestId"] = json!(id);
                }
                if require_failover && (!queue_inbox || updated["mode"] == "queue") {
                    effects.required_failover = Some(json!({
                        "rule": "chief-routing-failover", "group": "default", "outcome": "override",
                        "decision": "exception-used", "origin": "user", "scope": "host",
                    }));
                }
            }
            Err(_) => {
                findings.push(("policy-error", "error", "".into()));
                advice(
                    findings,
                    "wb-msg-footer",
                    "Could not stamp the WB_MSG footer from a verified local sender.",
                );
            }
        }
    }
    effects.input = (&updated != input).then_some(updated);
}

fn routine_intake<'a>(rules: &'a Value, intake: bool, kind: Option<&str>) -> Option<&'a str> {
    if !intake {
        return None;
    }
    let normalized = kind
        .filter(|kind| INBOX_KINDS.contains(kind))
        .unwrap_or("other");
    let fallback =
        matches!(normalized, "status" | "eta" | "progress" | "ack").then_some(ROUTINE_INBOX_REASON);
    let rule = rows(rules).find(|rule| {
        rule["id"] == "chief-inbox" && rule["action"] == "inbox.send" && rule["decide"] == "deny"
    });
    let Some((reason, when)) = rule.and_then(intake_rule) else {
        return fallback;
    };
    when.iter()
        .all(|(name, value)| {
            choices(value).iter().any(|choice| match name.as_str() {
                "intakeEnabled" => *choice == true,
                "messageKind" => *choice == normalized,
                _ => false, // The legacy adapter supplied only these two facts.
            })
        })
        .then_some(reason)
}

fn choices(value: &Value) -> &[Value] {
    value
        .as_array()
        .map_or(std::slice::from_ref(value), Vec::as_slice)
}

fn intake_rule(rule: &Value) -> Option<(&str, &serde_json::Map<String, Value>)> {
    let reason = super::exact_field(rule, "reason")?;
    let when = rule["when"].as_object()?;
    if rule.as_object()?.len() != 5 || when.is_empty() {
        return None;
    }
    when.iter()
        .all(|(name, value)| {
            let values = choices(value);
            !values.is_empty()
                && values.iter().all(|value| match name.as_str() {
                    "toChief" | "intakeEnabled" | "hasFinalFooter" | "hasChiefReference"
                    | "hasValidEta" => value.is_boolean(),
                    "messageKind" => value
                        .as_str()
                        .is_some_and(|kind| INBOX_KINDS.contains(&kind)),
                    "senderRole" => matches!(value.as_str(), Some("manager" | "worker")),
                    "sendMode" => {
                        matches!(value.as_str(), Some("auto" | "queue" | "steer" | "restart"))
                    }
                    _ => false,
                })
        })
        .then_some((reason, when))
}

fn valid_send(input: &Value, enrolled: bool) -> bool {
    input.as_object().is_some_and(|args| {
        args.keys().all(|key| {
            matches!(
                key.as_str(),
                "threadId"
                    | "message"
                    | "environmentId"
                    | "mode"
                    | "freshContext"
                    | "outputSchema"
                    | "clientRequestId"
            )
        })
    }) && field(input, "threadId").is_some()
        && field(input, "message").is_some_and(|message| message.encode_utf16().count() <= 120_000)
        && (input["environmentId"].is_null() || field(input, "environmentId").is_some())
        && (input["mode"].is_null()
            || matches!(
                input["mode"].as_str(),
                Some("auto" | "queue" | "steer" | "restart")
            ))
        && (input["freshContext"].is_null() || input["freshContext"].is_boolean())
        && (input["outputSchema"].is_null() || input["outputSchema"].is_object())
        && (enrolled
            || input["clientRequestId"].is_null()
            || field(input, "clientRequestId").is_some_and(|id| id.encode_utf16().count() <= 256))
}

fn stamp(
    ctx: &Context<'_>,
    caller: Option<&super::state::Thread>,
    recipient: Option<(&str, &str)>,
    message: &str,
    parsed: Option<&Footer<'_>>,
    eta: Option<&str>,
) -> io::Result<(String, String)> {
    let sender = caller.ok_or(io::ErrorKind::PermissionDenied)?;
    let environment = ctx
        .environment
        .as_deref()
        .ok_or(io::ErrorKind::PermissionDenied)?;
    if [environment, sender.id.as_str()]
        .into_iter()
        .any(|id| id.chars().any(|ch| ch.is_whitespace() || ch.is_control()))
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let last_eight = sender
        .id
        .char_indices()
        .rev()
        .nth(7)
        .map_or(0, |(index, _)| index);
    let prefix = &sender.id[last_eight..];
    if !valid_receipt(&format!("{prefix}:1")) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let kind = parsed
        .and_then(|footer| footer.kind)
        .filter(|kind| KINDS.contains(kind))
        .unwrap_or(if parsed.is_some() {
            "decision"
        } else {
            "request"
        });
    let reference = parsed
        .and_then(|footer| footer.re)
        .filter(|reference| *reference == "none" || valid_receipt(reference))
        .unwrap_or("none");
    if parsed.is_some_and(|footer| !footer.final_footer) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let goal = parsed.and_then(|footer| footer.goal).filter(|goal| {
        kind == "task"
            && goal.len() <= 128
            && !goal.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    });
    let sent = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| io::ErrorKind::InvalidData)?;
    let number = next_sequence(&ctx.paths.state, &sender.id)?;
    let id = format!("{prefix}:{number}");
    let mut envelope = format!(
        "-- WB_MSG from={environment}/{} kind={kind} sent={}Z id={id} re={reference}",
        sender.id,
        &sent[..16]
    );
    if let Some(eta) = eta {
        envelope.push_str(" eta=");
        envelope.push_str(eta);
    }
    if let Some(goal) = goal {
        envelope.push_str(" goal=");
        envelope.push_str(goal);
    }
    let (footer, suffix) = if let Some(footer) = parsed {
        (format!("{}{envelope}", footer.body), footer.suffix)
    } else {
        (format!("{message}\n\n{envelope}"), "")
    };
    let stamped = recipient
        .and_then(|(recipient, environment)| {
            super::signing::shadow(ctx, sender, (environment, recipient), &footer, suffix)
        })
        .unwrap_or_else(|| format!("{footer}{suffix}"));
    Ok((stamped, id))
}

struct SequenceLock(PathBuf);

impl Drop for SequenceLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("pid"));
        let _ = fs::remove_dir(&self.0);
    }
}

fn next_sequence(root: &Path, thread: &str) -> io::Result<u64> {
    super::state::trusted_directory(root)?;
    let dir = root.join("wbmsg");
    match fs::create_dir(&dir) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    super::state::trusted_directory(&dir)?;
    let key = super::sha256(thread);
    let counter = dir.join(format!("{key}.seq"));
    let lock = dir.join(format!("{key}.seq.lock"));
    let mut attempts = 0;
    let _guard = loop {
        match fs::create_dir(&lock) {
            Ok(()) => break SequenceLock(lock.clone()),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists && attempts < 10 => {
                attempts += 1;
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) => return Err(error),
        }
    };
    fs::write(lock.join("pid"), std::process::id().to_string())?;
    let previous = match super::state::read(&counter, 64) {
        Ok(bytes) => parse_sequence(&bytes).ok_or(io::ErrorKind::InvalidData)?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let old_name = thread.replace('/', "_") + ".seq";
            let safe = !old_name.contains(['\\', '\0'])
                && (!cfg!(windows) || !old_name.contains([':', '<', '>', '"', '|', '?', '*']));
            if safe {
                match super::state::read(&dir.join(old_name), 64) {
                    Ok(bytes) => parse_sequence(&bytes).ok_or(io::ErrorKind::InvalidData)?,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => 0,
                    Err(error) => return Err(error),
                }
            } else {
                0
            }
        }
        Err(error) => return Err(error),
    };
    let number = previous
        .checked_add(1)
        .filter(|number| *number <= 9_007_199_254_740_991)
        .ok_or(io::ErrorKind::InvalidData)?;
    let temporary = dir.join(format!("{key}.{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = write!(file, "{number}").and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| fs::rename(&temporary, &counter));
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map(|()| number)
}

fn parse_sequence(bytes: &[u8]) -> Option<u64> {
    std::str::from_utf8(bytes).ok()?.trim().parse().ok()
}

fn ostrom_available() -> bool {
    std::env::var_os("PATH").is_some_and(|path| {
        std::env::split_paths(&path).any(|dir| {
            let candidate = dir.join(if cfg!(windows) {
                "ostrom.exe"
            } else {
                "ostrom"
            });
            let Ok(metadata) = candidate.metadata() else {
                return false;
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            metadata.is_file()
        })
    })
}

pub(super) fn stop(ctx: &Context<'_>, findings: &mut Findings) {
    if !ctx.manager || ctx.event.get("stop_hook_active") == Some(&Value::Bool(true)) {
        return;
    }
    let text = ctx
        .event
        .get("last_assistant_message")
        .and_then(Value::as_str);
    if text
        .and_then(|text| footer(text, false))
        .is_some_and(|footer| footer.final_footer)
    {
        advice(
            findings,
            "wb-msg-footer",
            "Use WB_MSG only for cross-thread messages.",
        );
    }
}
