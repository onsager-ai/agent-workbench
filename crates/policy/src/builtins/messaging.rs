use super::Check;
use crate::compat::{valid_chief_route_id, valid_failover_reason};
use std::{collections::BTreeSet, time::Duration};

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
pub struct Address<'a> {
    pub environment: &'a str,
    pub thread: &'a str,
}

pub struct Inbox {
    pub chief: bool,
    pub coordinator: bool,
    pub queue: bool,
}

impl Inbox {
    pub fn classify(
        recipient: Option<Address<'_>>,
        chief: Option<Address<'_>>,
        coordinator: Option<Address<'_>>,
        intake_configured: bool,
    ) -> Self {
        let to_chief = recipient.is_some() && recipient == chief;
        let to_coordinator = recipient.is_some() && recipient == coordinator;
        Self {
            chief: to_chief,
            coordinator: to_coordinator,
            queue: intake_configured && (to_chief || to_coordinator),
        }
    }

    pub fn legacy_admits(
        &self,
        recipient: Option<Address<'_>>,
        footer: Option<Footer<'_>>,
        worker: bool,
        eta: bool,
    ) -> bool {
        !self.chief
            || worker
            || recipient.is_some_and(|address| {
                chief_admits(address.thread, footer, std::iter::empty(), eta, !self.queue)
            })
    }

    pub fn advisory<'a>(
        &self,
        routine_advice: Option<&'a str>,
        kind: Option<&str>,
        worker: bool,
        legacy: bool,
        checkpoint_configured: bool,
    ) -> Option<InboxAdvisory<'a>> {
        if let Some(reason) = routine_advice {
            return Some(InboxAdvisory::Message(reason));
        }
        let result = !worker && (self.chief || self.coordinator) && kind == Some("result");
        if !legacy && !result {
            Some(InboxAdvisory::Message(CHECKPOINT_REASON))
        } else if result && checkpoint_configured {
            Some(InboxAdvisory::CheckOstrom)
        } else {
            None
        }
    }
}

pub const CHECKPOINT_REASON: &str =
    "Record routine results and acknowledgments with `ostrom checkpoint add`.";

pub enum InboxAdvisory<'a> {
    Message(&'a str),
    CheckOstrom,
}

#[derive(Clone, Copy)]
pub struct Footer<'a> {
    pub kind: Option<&'a str>,
    /// The thread suffix in a syntactically valid reply reference.
    pub reply_thread_suffix: Option<&'a str>,
}

pub fn references_thread(footer: Footer<'_>, thread: &str) -> bool {
    let start = thread
        .char_indices()
        .rev()
        .nth(7)
        .map_or(0, |(index, _)| index);
    footer.reply_thread_suffix == Some(&thread[start..])
}

pub fn chief_admits<'a>(
    thread: &str,
    footer: Option<Footer<'_>>,
    previous: impl IntoIterator<Item = (&'a str, Duration)>,
    eta: bool,
    status_allowed: bool,
) -> bool {
    let Some(footer) = footer else {
        return false;
    };
    if matches!(
        footer.kind,
        Some("decision-request" | "blocked" | "alert" | "review" | "decision")
    ) {
        return true;
    }
    if footer.kind != Some("result") && !(footer.kind == Some("status") && status_allowed && eta) {
        return false;
    }
    footer.reply_thread_suffix.is_some()
        && (references_thread(footer, thread)
            || previous.into_iter().any(|(thread, age)| {
                age <= Duration::from_secs(30 * 24 * 60 * 60) && references_thread(footer, thread)
            }))
}

pub struct ChiefRouting<'a> {
    pub allowed_senders: Vec<Address<'a>>,
    pub audit_failover: bool,
}

pub fn failover_audit_rule(
    required: bool,
    can_rewrite: bool,
    sender: Option<Address<'_>>,
) -> Option<(Check, &'static str)> {
    (required && (!can_rewrite || sender.is_none())).then_some((
        Check::ChiefRoutingFailover,
        "Could not record the Chief PM failover audit event. Send through the Coordinator.",
    ))
}

impl ChiefRouting<'_> {
    /// Return whether a failover receipt is required for this send.
    pub fn admit(
        &self,
        sender: Option<Address<'_>>,
        failover_reason: Option<&str>,
        kind: Option<&str>,
    ) -> Result<bool, (Check, &'static str)> {
        let mut seen = BTreeSet::new();
        if self.allowed_senders.len() > 32
            || self.allowed_senders.iter().any(|address| {
                !valid_chief_route_id(address.environment)
                    || !valid_chief_route_id(address.thread)
                    || !seen.insert(*address)
            })
        {
            return Err(CHIEF_ROUTING_UNVERIFIED);
        }
        if sender.is_some_and(|sender| self.allowed_senders.contains(&sender)) {
            return Ok(false);
        }
        if self.audit_failover
            && failover_reason.is_some_and(valid_failover_reason)
            && matches!(kind, Some("decision-request" | "blocked" | "alert"))
        {
            Ok(true)
        } else {
            Err((
                Check::ChiefRouting,
                "Send owner matters and blockers through the configured Coordinator.",
            ))
        }
    }
}

pub const CHIEF_ROUTING_UNVERIFIED: (Check, &str) = (
    Check::PolicyError,
    "The Chief inbox routing could not be verified.",
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chief_checks_reply_scope_and_status_intake() {
        let reply = |kind| {
            Some(Footer {
                kind: Some(kind),
                reply_thread_suffix: Some("previous"),
            })
        };
        let current = "thread-current0";
        let previous = "thread-previous";
        let limit = Duration::from_secs(30 * 24 * 60 * 60);
        assert!(chief_admits(
            current,
            reply("result"),
            [(previous, limit)],
            false,
            false
        ));
        assert!(!chief_admits(
            current,
            reply("result"),
            [(previous, limit + Duration::from_nanos(1))],
            false,
            false
        ));
        assert!(chief_admits(
            current,
            reply("status"),
            [(previous, limit)],
            true,
            true
        ));
        assert!(!chief_admits(
            current,
            reply("status"),
            [(previous, limit)],
            true,
            false
        ));
        assert!(!chief_admits(current, None, [], true, true));
    }

    #[test]
    fn routing_uses_the_verified_sender_and_requires_audited_failover() {
        let sender = Address {
            thread: "manager",
            environment: "env",
        };
        let mut routing = ChiefRouting {
            allowed_senders: vec![sender],
            audit_failover: true,
        };
        assert_eq!(routing.admit(Some(sender), None, None), Ok(false));
        assert_eq!(
            routing.admit(None, Some("Coordinator unavailable"), Some("alert")),
            Ok(true)
        );
        assert_eq!(
            routing
                .admit(None, Some("Coordinator unavailable"), Some("result"))
                .unwrap_err()
                .0,
            Check::ChiefRouting
        );
        assert_eq!(
            failover_audit_rule(true, true, None).unwrap().0,
            Check::ChiefRoutingFailover
        );
        assert_eq!(
            failover_audit_rule(true, false, Some(sender)).unwrap().0,
            Check::ChiefRoutingFailover
        );
        assert_eq!(failover_audit_rule(true, true, Some(sender)), None);
        routing.allowed_senders.push(sender);
        assert_eq!(
            routing.admit(Some(sender), None, None),
            Err(CHIEF_ROUTING_UNVERIFIED)
        );
    }

    #[test]
    fn routine_inbox_advice_precedes_the_legacy_admission_warning() {
        let chief = Address {
            thread: "chief",
            environment: "env",
        };
        let active = Inbox::classify(Some(chief), Some(chief), None, true);
        let inactive = Inbox::classify(Some(chief), Some(chief), None, false);
        assert!(matches!(
            active.advisory(Some("Record status in Ostrom."), Some("status"), false, false, false),
            Some(InboxAdvisory::Message(reason)) if reason != CHECKPOINT_REASON
        ));
        assert!(matches!(
            inactive.advisory(None, Some("status"), false, false, false),
            Some(InboxAdvisory::Message(reason)) if reason == CHECKPOINT_REASON
        ));
        assert!(matches!(
            active.advisory(None, Some("result"), false, false, true),
            Some(InboxAdvisory::CheckOstrom)
        ));
    }
}
