//! Common policy finding resolution.

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Effect {
    Allow,
    Deny,
    Ask,
    Warn,
    Rewrite,
}

#[derive(Debug, Clone)]
pub struct Finding {
    pub source: String,
    pub effect: Effect,
    /// Safe explanatory text for diagnostics.
    pub reason: String,
}

/// When a point-of-use check ran. An Allow at either phase records the
/// policy decision for that check, rather than the outcome of an effect.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum AuthorizationPhase {
    Initial,
    Commit,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum AuthorizationCheck {
    /// A check on the whole invocation before resolving individual targets.
    Invocation,
    Delegation,
    /// Zero-based index in the resolved operation list, including any
    /// implicit operations such as creation of missing workspace parents.
    Operation(usize),
}

/// Request-local diagnostics for the trusted host. These events carry no
/// operation bindings or request contents. Only checks that ran emit
/// findings. A later check can still withhold the entire batch.
#[derive(Debug, Clone, Copy)]
pub enum AuthorizationAudit<'a> {
    Finding {
        phase: AuthorizationPhase,
        check: AuthorizationCheck,
        finding: &'a Finding,
    },
    /// The request or assignment binding changed and execution was withheld.
    Changed { phase: AuthorizationPhase },
    /// The enrolled policy no longer matches the approved revision.
    PolicyChanged { phase: AuthorizationPhase },
}

pub(crate) enum Unmet {
    False,
    Unknown,
}

/// Preserve every unmet condition. Advice requires a complete observation,
/// while enforcement must honor a known denial even when another fact is absent.
pub(crate) fn unmet_conditions<'a>(
    names: impl IntoIterator<Item = &'a str>,
    mut observed: impl FnMut(&str) -> Option<bool>,
) -> impl Iterator<Item = (&'a str, Unmet)> {
    names
        .into_iter()
        .filter_map(move |name| match observed(name) {
            None => Some((name, Unmet::Unknown)),
            Some(false) => Some((name, Unmet::False)),
            Some(true) => None,
        })
}

/// Resolve decisive findings in input order, keeping the first tie.
/// Warnings remain available in the input and never grant authority.
/// Multiple rewrites require structured equality, so this entry point
/// denies when more than one rewrite is proposed. Defaults other than Allow
/// fail closed.
pub fn resolve(default: Effect, findings: &[Finding]) -> Finding {
    resolve_with_rewrites::<str>(default, findings, |_| None)
}

/// Resolve findings with replacements supplied separately by finding index.
/// Equal replacements coalesce. Differing or unverifiable competing
/// replacements deny, without including any replacement in the result.
pub fn resolve_with_rewrites<'a, T: Eq + ?Sized + 'a>(
    default: Effect,
    findings: &[Finding],
    mut replacement: impl FnMut(usize) -> Option<&'a T>,
) -> Finding {
    let mut ask = None;
    let mut rewrite = None;
    let mut allow = None;
    let mut conflict = None;
    for (index, finding) in findings.iter().enumerate() {
        match finding.effect {
            Effect::Deny => return finding.clone(),
            Effect::Ask => {
                ask.get_or_insert(finding);
            }
            Effect::Rewrite => {
                let proposed = replacement(index);
                match rewrite {
                    None => rewrite = Some((finding, proposed)),
                    Some((first, prior)) if prior.zip(proposed).is_none_or(|(a, b)| a != b) => {
                        conflict = Some(first);
                    }
                    Some(_) => {}
                }
            }
            Effect::Allow => {
                allow.get_or_insert(finding);
            }
            Effect::Warn => {}
        }
    }
    if let Some(first) = conflict {
        return Finding {
            source: first.source.clone(),
            effect: Effect::Deny,
            reason: "conflicting policy rewrites".into(),
        };
    }
    ask.or(rewrite.map(|(finding, _)| finding))
        .or(allow)
        .cloned()
        .unwrap_or_else(|| {
            let (effect, reason) = if default == Effect::Allow {
                (Effect::Allow, "allowed by default")
            } else {
                (Effect::Deny, "denied by default")
            };
            Finding {
                source: "default".into(),
                effect,
                reason: reason.into(),
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn finding(source: &str, effect: Effect, reason: &str) -> Finding {
        Finding {
            source: source.into(),
            effect,
            reason: reason.into(),
        }
    }

    #[test]
    fn decisive_effects_take_precedence_and_keep_the_first_tie() {
        let findings = [
            finding("warning", Effect::Warn, "notice"),
            finding("allow", Effect::Allow, "granted"),
            finding("rewrite", Effect::Rewrite, "replacement"),
            finding("first ask", Effect::Ask, "approval needed"),
            finding("second ask", Effect::Ask, "another approval"),
            finding("deny", Effect::Deny, "blocked"),
        ];
        for (count, source, effect) in [
            (1, "default", Effect::Deny),
            (2, "allow", Effect::Allow),
            (3, "rewrite", Effect::Rewrite),
            (4, "first ask", Effect::Ask),
            (5, "first ask", Effect::Ask),
            (6, "deny", Effect::Deny),
        ] {
            let decision = resolve(Effect::Deny, &findings[..count]);
            assert_eq!(
                (decision.source.as_str(), decision.effect),
                (source, effect)
            );
        }
        assert_eq!(resolve(Effect::Allow, &findings[..1]).effect, Effect::Allow);
        assert_eq!(resolve(Effect::Warn, &[]).effect, Effect::Deny);
    }

    #[test]
    fn rewrites_coalesce_by_replacement_and_conflicts_fail_closed() {
        let findings = [
            finding("original", Effect::Rewrite, "first rule"),
            finding("duplicate", Effect::Rewrite, "second rule"),
            finding("different", Effect::Rewrite, "first rule"),
            finding("approval", Effect::Ask, "approve"),
        ];
        let replacements = ["replacement A", "replacement A", "replacement B"];
        let same = resolve_with_rewrites(Effect::Deny, &findings[..2], |i| {
            replacements.get(i).copied()
        });
        assert_eq!(
            (same.source.as_str(), same.reason.as_str()),
            ("original", "first rule")
        );
        let conflict =
            resolve_with_rewrites(Effect::Allow, &findings, |i| replacements.get(i).copied());
        assert_eq!(conflict.effect, Effect::Deny);
        assert_eq!(conflict.reason, "conflicting policy rewrites");
        assert_eq!(resolve(Effect::Allow, &findings[..2]).effect, Effect::Deny);
        assert_eq!(
            resolve(Effect::Allow, &[findings[0].clone(), findings[2].clone()]).effect,
            Effect::Deny
        );
    }
}
