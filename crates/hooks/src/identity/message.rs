use super::{field, has, nonblank, receipt_number, rows, signal, Context, Effects, Observations};
use policy::builtins::{self, messaging, Check, MessageMode};
use policy::compat::{
    routine_intake, valid_fact_identifier, valid_inbox_footer_kind, Fact, Facts,
    CHIEF_FAILOVER_PREFIX, ROUTINE_INTAKE_ADVICE,
};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    time::Duration,
};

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
        && result.kind.is_some_and(valid_inbox_footer_kind)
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

fn address(value: &Value) -> Option<messaging::Address<'_>> {
    Some(messaging::Address {
        environment: field(value, "environment")?,
        thread: field(value, "thread")?,
    })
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

fn inbox_footer<'a>(parsed: &Footer<'a>) -> Option<messaging::Footer<'a>> {
    parsed.final_footer.then(|| messaging::Footer {
        kind: parsed.kind,
        reply_thread_suffix: parsed.re.and_then(|receipt| {
            let (suffix, number) = receipt.rsplit_once(':')?;
            receipt_number(number).then_some(suffix)
        }),
    })
}

pub(super) fn chief_admits(
    thread: &str,
    parsed: Option<&Footer<'_>>,
    previous: &Value,
    eta: bool,
    status: bool,
) -> bool {
    let previous = rows(previous).filter_map(|row| {
        let thread = field(row, "thread")?;
        let moved_at = super::parse_timestamp(field(row, "moved_at")?)?;
        let age = Duration::try_from(time::OffsetDateTime::now_utc() - moved_at).ok()?;
        Some((thread, age))
    });
    messaging::chief_admits(thread, parsed.and_then(inbox_footer), previous, eta, status)
}

fn chief_routing(routing: &Value) -> Option<messaging::ChiefRouting<'_>> {
    let chief = routing["chief"]
        .as_object()
        .filter(|chief| chief.len() == 1)?;
    let failover = &routing["failover"];
    if has(routing, "failover")
        && !failover.is_array()
        && !(failover.as_object().is_some_and(|obj| obj.len() == 1)
            && failover["audit"].is_boolean())
    {
        return None;
    }
    let allowed_senders = chief
        .get("allowed_senders")?
        .as_array()?
        .iter()
        .map(|sender| {
            (sender.as_object()?.len() == 2).then_some(())?;
            Some(messaging::Address {
                environment: sender["environment"].as_str()?,
                thread: sender["thread"].as_str()?,
            })
        })
        .collect::<Option<_>>()?;
    Some(messaging::ChiefRouting {
        allowed_senders,
        audit_failover: failover["audit"] == true,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Delivery {
    Text,
    Attachments,
    EditQueued,
    PromoteQueued,
}

impl Delivery {
    pub(super) fn for_tool(tool: &str, input: &Value) -> Option<Self> {
        match tool {
            "t3_thread_send" => Some(Self::Text),
            "t3_thread_send_attachments" => Some(Self::Attachments),
            "t3_queue" if input["action"] == "edit" => Some(Self::EditQueued),
            "t3_queue" if input["action"] == "promote_to_steer" => Some(Self::PromoteQueued),
            _ => None,
        }
    }

    fn mode(self, input: &Value) -> Option<&str> {
        match self {
            Self::Attachments => Some("auto"),
            Self::EditQueued => Some("queue"),
            Self::PromoteQueued => Some("steer"),
            Self::Text if input["mode"].is_null() => Some("auto"),
            Self::Text => input["mode"]
                .as_str()
                .filter(|mode| matches!(*mode, "auto" | "queue" | "steer" | "restart")),
        }
    }
}

pub(super) fn check(
    ctx: &Context<'_>,
    input: &Value,
    delivery: Delivery,
    rewrite: bool,
    findings: &mut Observations,
    effects: &mut Effects,
) {
    let mode = ctx.base()["policy"].get("rule_mode");
    let live = ctx.live_policy_error || mode.is_some_and(|mode| mode != "preview");
    let text_send = delivery == Delivery::Text;
    let rewrite = rewrite && text_send;
    let address_error = "Could not verify the inbox delivery address.";
    let Some(mode) = delivery.mode(input) else {
        signal(
            findings,
            Check::ConfiguredRule,
            "Could not verify the inbox delivery mode.",
        );
        return;
    };
    // Attachment sends always use the local environment and auto delivery.
    let local = ctx.environment.as_deref();
    let explicit = if delivery == Delivery::Attachments || input["environmentId"].is_null() {
        None
    } else {
        let Some(environment) = input["environmentId"]
            .as_str()
            .filter(|id| valid_fact_identifier(id))
        else {
            signal(findings, Check::ConfiguredRule, address_error);
            return;
        };
        Some(environment)
    };
    let environment = explicit.or(local);
    let target = if !text_send && input.is_object() && input["threadId"].is_null() {
        ctx.caller
            .get()
            .filter(|row| {
                (!ctx.native_worker || row.child())
                    && environment.is_some()
                    && environment == local
                    && ctx
                        .paths
                        .ambient
                        .as_deref()
                        .is_none_or(|ambient| ambient == row.id.as_str())
            })
            .map(|row| row.id.as_str())
    } else {
        input["threadId"].as_str()
    }
    .filter(|id| valid_fact_identifier(id));
    if target.is_none() || (!text_send && !environment.is_some_and(valid_fact_identifier)) {
        signal(findings, Check::ConfiguredRule, address_error);
        return;
    }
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
    let recipient = target
        .zip(environment)
        .map(|(thread, environment)| messaging::Address {
            environment,
            thread,
        });
    let inbox = messaging::Inbox::classify(
        recipient,
        address(chief),
        address(coordinator),
        coordinator.is_object(),
    );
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
                || (recipient.is_some() && recipient == address(&ctx.policy()["chief_pm"]))
        });
    let enrolled = !sending_worker
        && (ctx.harness != "claude" || caller.is_some_and(super::state::Thread::top));
    let message = match delivery {
        Delivery::Text | Delivery::Attachments => input["message"].as_str(),
        Delivery::EditQueued => input["text"].as_str(),
        Delivery::PromoteQueued => None,
    }
    .unwrap_or("");
    let raw_footer = footer(message, enrolled);
    let malformed = enrolled && !raw_footer.as_ref().is_some_and(|footer| footer.valid);
    if malformed && text_send {
        signal(
            findings,
            Check::WbMsgFooter,
            "Add one final WB_MSG footer with a defined kind and a valid re field.",
        );
    }
    let parsed = if malformed { None } else { raw_footer.as_ref() };

    let mut require_failover = false;
    let routing = &ctx.base()["routing"];
    let sender = caller
        .zip(ctx.environment.as_deref())
        .map(|(row, environment)| messaging::Address {
            environment,
            thread: &row.id,
        });
    if inbox.chief
        && ["chief", "failover"]
            .into_iter()
            .any(|key| has(routing, key) && !routing[key].is_array())
    {
        let reason = message
            .split_once('\n')
            .and_then(|(first, _)| first.strip_prefix(CHIEF_FAILOVER_PREFIX));
        let result = chief_routing(routing)
            .ok_or(messaging::CHIEF_ROUTING_UNVERIFIED)
            .and_then(|routing| {
                routing.admit(sender, reason, parsed.and_then(|footer| footer.kind))
            });
        match result {
            Ok(required) => require_failover = required,
            Err((check, reason)) => signal(findings, check, reason),
        }
    }
    let queue = match builtins::message_mode(
        target.is_some(),
        mode == "queue",
        inbox.queue,
        manager_target,
        sending_worker,
        rewrite,
    ) {
        MessageMode::Keep => false,
        MessageMode::Queue => true,
        MessageMode::Reject(check) => {
            let reason = match delivery {
                Delivery::Attachments => {
                    "This destination requires queue mode. Attachment sends use auto mode."
                }
                Delivery::PromoteQueued => {
                    "This destination requires queue mode. Keep the message queued."
                }
                _ if check == Check::WorkerSendMode => builtins::WORKER_QUEUE_REASON,
                _ => check.rule().description,
            };
            signal(findings, check, reason);
            return;
        }
    };
    let worker_without_sender =
        ctx.native_worker && (caller.is_none() || ctx.environment.is_none());
    let (eta, eta_issue) = parsed.map_or((None, false), |footer| {
        self::eta(footer, !worker_without_sender)
    });
    if eta_issue && text_send {
        signal(
            findings,
            Check::WbMsgFooter,
            "Use one valid UTC ETA in YYYY-MM-DDTHH:MMZ format.",
        );
    }
    let kind = parsed.and_then(|footer| footer.kind);
    let legacy = inbox.legacy_admits(
        recipient,
        parsed.and_then(inbox_footer),
        sending_worker,
        eta.is_some(),
    );
    match inbox.advisory(
        routine_intake(&base["rules"], inbox.queue, kind),
        kind,
        sending_worker,
        legacy,
        base["manager_result_checkpoint"] == "ostrom",
    ) {
        Some(messaging::InboxAdvisory::Message(reason)) => {
            let reason = if live && reason != messaging::CHECKPOINT_REASON {
                ROUTINE_INTAKE_ADVICE
            } else {
                reason
            };
            signal(findings, Check::ChiefInboxAdvisory, reason.to_owned());
        }
        Some(messaging::InboxAdvisory::CheckOstrom) if ostrom_available() => {
            signal(
                findings,
                Check::ChiefInboxAdvisory,
                messaging::CHECKPOINT_REASON,
            );
        }
        _ => {}
    }
    super::roster::observe_chief(ctx, target, environment, parsed, eta.is_some(), legacy);
    let can_stamp = rewrite && valid_send(input, enrolled);
    if let Some((check, reason)) =
        messaging::failover_audit_rule(require_failover, can_stamp, sender)
    {
        signal(findings, check, reason);
        return;
    }
    if findings.iter().any(|(check, _)| check.denies()) {
        return;
    }
    if queue && !can_stamp {
        signal(
            findings,
            Check::ChiefInbox,
            Check::ChiefInbox.rule().description,
        );
        return;
    }
    let rules = super::live_rules(ctx, findings);
    let facts = rules.map(|_| {
        let mut facts = inbox_facts(ctx, (target, environment), mode);
        if sending_worker && ctx.manager {
            facts.insert("senderRole".into(), Fact::Label("worker".into()));
        }
        // Promotion takes a queued run ID. The request carries no message facts.
        if delivery != Delivery::PromoteQueued {
            message_facts(
                &mut facts,
                raw_footer.as_ref(),
                address(chief),
                eta.is_some(),
            );
        }
        facts
    });
    if let Some((rules, facts)) = rules.zip(facts.as_ref()) {
        if check_live(rules, facts, findings) {
            return;
        }
    }
    if !can_stamp || findings.iter().any(|(check, _)| check.denies()) {
        return;
    }
    let mut updated = input.clone();
    if queue {
        updated["mode"] = json!("queue");
    }
    let default_request = !sending_worker && manager_target && !malformed;
    if worker_without_sender && parsed.is_some() {
        signal(findings, Check::WbMsgFooter, "");
    } else if parsed.is_some() || default_request {
        match stamp(ctx, caller, target.zip(environment), message, parsed, eta) {
            Ok((stamped, id)) => {
                updated["message"] = json!(stamped);
                if enrolled {
                    updated["clientRequestId"] = json!(id);
                }
                if require_failover && (!inbox.queue || updated["mode"] == "queue") {
                    effects.required_failover = Some(json!({
                        "rule": "chief-routing-failover", "group": "default", "outcome": "override",
                        "decision": "exception-used", "origin": "user", "scope": "host",
                    }));
                }
            }
            Err(_) => {
                findings.push((Check::PolicyError, "".into()));
                signal(
                    findings,
                    Check::WbMsgFooter,
                    "Could not stamp the WB_MSG footer from a verified local sender.",
                );
            }
        }
    }
    if require_failover && effects.required_failover.is_none() {
        signal(
            findings,
            Check::ChiefRoutingFailover,
            crate::FAILOVER_RECEIPT_ERROR,
        );
        return;
    }
    if let (Some(rules), Some(mut facts)) = (rules, facts) {
        let mut changed = false;
        if queue {
            facts.insert("sendMode".into(), Fact::Label("queue".into()));
            changed = true;
        }
        if updated["message"] != input["message"] {
            let stamped = updated["message"]
                .as_str()
                .and_then(|message| footer(message, enrolled));
            let eta = stamped
                .as_ref()
                .and_then(|footer| self::eta(footer, false).0);
            message_facts(&mut facts, stamped.as_ref(), address(chief), eta.is_some());
            changed = true;
        }
        if changed && check_live(rules, &facts, findings) {
            return;
        }
    }
    effects.input = (&updated != input).then_some(updated);
}

fn check_live(rules: &builtins::LiveRules, facts: &Facts, findings: &mut Observations) -> bool {
    let Some(reason) = rules.denial("inbox.send", facts) else {
        return false;
    };
    signal(findings, Check::ConfiguredRule, reason);
    true
}

fn inbox_facts(
    ctx: &Context<'_>,
    (thread, environment): (Option<&str>, Option<&str>),
    mode: &str,
) -> Facts {
    let mut facts = super::sender_facts(ctx);
    super::identifier_fact(&mut facts, "recipientThread", thread);
    super::identifier_fact(&mut facts, "recipientEnvironment", environment);
    if let Some(recipient) = thread
        .filter(|thread| valid_fact_identifier(thread))
        .zip(environment.filter(|environment| valid_fact_identifier(environment)))
        .map(|(thread, environment)| messaging::Address {
            thread,
            environment,
        })
    {
        let policy = &ctx.base()["policy"];
        let coordinator = &policy["inbox_intake"]["coordinator"];
        let inbox = messaging::Inbox::classify(
            Some(recipient),
            address(&policy["chief_pm"]),
            address(coordinator),
            coordinator.is_object(),
        );
        let parent = Some(recipient.environment) == ctx.environment.as_deref()
            && ctx.caller.get().is_some_and(|row| {
                row.parent() == Some(recipient.thread)
                    || (ctx.native_worker && row.top() && row.id == recipient.thread)
            });
        let role = if inbox.chief {
            Some("chief")
        } else if inbox.coordinator {
            Some("coordinator")
        } else if parent {
            Some("parent")
        } else if super::contains(&ctx.policy()["manager_threads"], recipient.thread) {
            Some("manager")
        } else if ctx.manager
            || ctx.caller.get().is_some()
            || ctx
                .environment
                .as_deref()
                .is_some_and(|local| recipient.environment != local)
        {
            Some("other")
        } else {
            None
        };
        if let Some(role) = role {
            facts.insert("recipientRole".into(), Fact::Label(role.into()));
        }
        facts.insert("toChief".into(), Fact::Flag(inbox.chief));
        facts.insert("intakeEnabled".into(), Fact::Flag(inbox.queue));
    }
    facts.insert("sendMode".into(), Fact::Label(mode.into()));
    facts
}

fn message_facts(
    facts: &mut Facts,
    footer: Option<&Footer<'_>>,
    chief: Option<messaging::Address<'_>>,
    valid_eta: bool,
) {
    let footer = footer.and_then(inbox_footer);
    let kind = footer
        .and_then(|footer| footer.kind)
        .filter(|kind| valid_inbox_footer_kind(kind))
        .unwrap_or("other");
    let chief_reference = footer
        .zip(chief)
        .is_some_and(|(footer, chief)| messaging::references_thread(footer, chief.thread));
    facts.insert("messageKind".into(), Fact::Label(kind.into()));
    facts.insert("hasFinalFooter".into(), Fact::Flag(footer.is_some()));
    facts.insert("hasChiefReference".into(), Fact::Flag(chief_reference));
    facts.insert("hasValidEta".into(), Fact::Flag(valid_eta));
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
        .filter(|kind| valid_inbox_footer_kind(kind))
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

pub(super) fn stop(ctx: &Context<'_>, findings: &mut Observations) {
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
        signal(
            findings,
            Check::WbMsgFooter,
            "Use WB_MSG only for cross-thread messages.",
        );
    }
}
