//! Host-side checks for a worker session created and resumed under a hold.

use super::{refusal, AuthorizedChild, LayeredPolicy, Operation, TaskBinding};
use crate::engine::{AuthorizationAudit, AuthorizationCheck, AuthorizationPhase, Finding};
pub use schema::RunChoice;

/// The selected host confirms this exact run, including support for every
/// option, the resolved LLM provider (even if defaulted in YAML), and
/// the ability to keep the worker inert until its assignment is
/// bound. Obtain this from the adapter, never from the tool request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmedRun {
    pub settings: RunChoice,
    pub isolated_hold: bool,
    pub native_read_only: bool,
}

/// The host attests to the actual session, its direct parent, and its actual
/// run while the session is still held. At launch this must come from the
/// native launch of the prepared request. On resume, refresh the assignment
/// and native guarantees, including the validity of the inherited chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeldChild {
    pub held: bool,
    pub parent_session: String,
    pub task: TaskBinding,
    pub run: ConfirmedRun,
}

/// Permission to provision a held session. The worker cannot receive the
/// task or exercise any authority until binding succeeds.
#[derive(Debug)]
#[must_use]
pub struct PreparedDelegation {
    policy_digest: String,
    parent: TaskBinding,
    confirmed_run: ConfirmedRun,
    child: AuthorizedChild,
}

impl PreparedDelegation {
    pub fn run(&self) -> &RunChoice {
        &self.confirmed_run.settings
    }

    pub fn child(&self) -> &AuthorizedChild {
        &self.child
    }
}

/// Runtime binding retained by the host for the lifetime of the child.
#[derive(Debug)]
#[must_use]
pub struct BoundDelegation {
    prepared: PreparedDelegation,
    child: HeldChild,
}

impl BoundDelegation {
    pub fn task(&self) -> &TaskBinding {
        &self.child.task
    }
}

impl LayeredPolicy {
    /// The complete configured choice for a known role, before the host
    /// verifies availability, isolation and the assignment. Never combine
    /// individual fields from different harnesses or fall back on failure.
    pub fn configured_run(&self, role: &str) -> Option<&RunChoice> {
        if role == "manager" {
            return None;
        }
        self.base
            .agents
            .get(role)?
            .run
            .as_ref()
            .or(self.base.defaults.run.as_ref())
    }

    /// Authorize before provisioning any child. The adapter supplies the
    /// current parent and independent approval, then provisions a held
    /// session with the complete selected settings from the trusted base.
    pub fn prepare_delegation(
        &self,
        parent: &TaskBinding,
        operation: &Operation,
        confirmed: &ConfirmedRun,
    ) -> Result<PreparedDelegation, String> {
        let (child, _) = self
            .authorize_delegation(parent, operation, confirmed)
            .map_err(|finding| finding.reason)?;
        self.check_run(&child.role, confirmed)?;
        Ok(PreparedDelegation {
            policy_digest: self.digest()?,
            parent: parent.clone(),
            confirmed_run: confirmed.clone(),
            child,
        })
    }

    fn authorize_delegation(
        &self,
        parent: &TaskBinding,
        operation: &Operation,
        confirmed: &ConfirmedRun,
    ) -> Result<(AuthorizedChild, Finding), Finding> {
        let mut dispatch = operation.clone();
        let request = dispatch
            .child
            .as_mut()
            .ok_or_else(|| refusal("delegation.request", "child request is missing"))?;
        request.isolated_launch_supported = confirmed.isolated_hold;
        request.native_read_only_supported = confirmed.native_read_only;
        let (permit, finding) = self.authorize_with_finding(parent, &dispatch)?;
        let child = permit
            .child
            .ok_or_else(|| refusal("delegation.approval", "delegate authorization is missing"))?;
        Ok((child, finding))
    }

    fn check_run(&self, role: &str, confirmed: &ConfirmedRun) -> Result<(), String> {
        let requested_run = self
            .configured_run(role)
            .ok_or("worker has no configured execution settings")?;
        if !same_run(requested_run, &confirmed.settings)
            || confirmed
                .settings
                .llm_provider
                .as_deref()
                .is_none_or(|provider| provider.trim().is_empty())
            || requested_run
                .llm_provider
                .as_ref()
                .is_some_and(|provider| confirmed.settings.llm_provider.as_ref() != Some(provider))
        {
            return Err(
                "confirmed worker run differs from the configured execution settings".into(),
            );
        }
        Ok(())
    }

    /// Consume the prepared authorization and bind the authenticated session
    /// while it is held. Recheck using fresh parent and operation evidence.
    /// On failure the host must keep the child held or dispose of it.
    pub fn bind_delegation(
        &self,
        prepared: PreparedDelegation,
        parent: &TaskBinding,
        operation: &Operation,
        held: HeldChild,
    ) -> Result<BoundDelegation, String> {
        self.check_held_child(
            &prepared,
            parent,
            operation,
            &held,
            AuthorizationPhase::Commit,
            &mut |_| {},
        )?;
        Ok(BoundDelegation {
            prepared,
            child: held,
        })
    }

    /// Reauthorize a held session before resuming work. A change in identity,
    /// effective settings, assignment, or policy requires a fresh dispatch.
    pub fn resume_delegation(
        &self,
        bound: &BoundDelegation,
        parent: &TaskBinding,
        operation: &Operation,
        held: &HeldChild,
    ) -> Result<(), String> {
        self.resume_delegation_audited(
            bound,
            parent,
            operation,
            held,
            AuthorizationPhase::Initial,
            |_| {},
        )
    }

    /// Recheck the delegation and expose its policy finding and any
    /// binding drift to the consuming host before it performs effects.
    pub fn resume_delegation_audited(
        &self,
        bound: &BoundDelegation,
        parent: &TaskBinding,
        operation: &Operation,
        held: &HeldChild,
        phase: AuthorizationPhase,
        mut audit: impl FnMut(AuthorizationAudit<'_>),
    ) -> Result<(), String> {
        let grant =
            self.check_held_child(&bound.prepared, parent, operation, held, phase, &mut audit)?;
        if held.task != bound.child.task {
            audit(AuthorizationAudit::Changed { phase });
            return Err("resumed worker differs from its bound session or assignment".into());
        }
        audit(AuthorizationAudit::Finding {
            phase,
            check: AuthorizationCheck::Delegation,
            finding: &grant,
        });
        Ok(())
    }

    fn check_held_child(
        &self,
        prepared: &PreparedDelegation,
        parent: &TaskBinding,
        operation: &Operation,
        held: &HeldChild,
        phase: AuthorizationPhase,
        audit: &mut impl FnMut(AuthorizationAudit<'_>),
    ) -> Result<Finding, String> {
        if !held.held {
            audit(AuthorizationAudit::Changed { phase });
            return Err("worker session is not held for assignment verification".into());
        }
        let (child, grant) = self
            .authorize_delegation(parent, operation, &held.run)
            .map_err(|finding| {
                audit(AuthorizationAudit::Finding {
                    phase,
                    check: AuthorizationCheck::Delegation,
                    finding: &finding,
                });
                finding.reason
            })?;
        // A changed run can invalidate a grant before the binding comparison.
        // Distinguish an edited policy from a different run reported by the host.
        let policy_changed = self.digest()? != prepared.policy_digest;
        let change = if policy_changed {
            AuthorizationAudit::PolicyChanged { phase }
        } else {
            AuthorizationAudit::Changed { phase }
        };
        self.check_run(&child.role, &held.run)
            .inspect_err(|_| audit(change))?;
        if policy_changed || &prepared.parent != parent || child != prepared.child {
            audit(change);
            return Err("worker policy, parent or assignment changed after authorization".into());
        }
        let actual = &held.run;
        let expected = &prepared.confirmed_run;
        if !same_run(&expected.settings, &actual.settings)
            || expected.settings.llm_provider != actual.settings.llm_provider
            || expected.isolated_hold != actual.isolated_hold
            || expected.native_read_only != actual.native_read_only
        {
            audit(AuthorizationAudit::Changed { phase });
            return Err("actual worker run or capabilities differ from the confirmed route".into());
        }
        prepared
            .child
            .validate_session(&held.task)
            .inspect_err(|_| {
                audit(AuthorizationAudit::Changed { phase });
            })?;
        if held.parent_session != parent.session_id
            || held.task.ceiling.is_empty()
            || parent
                .connections
                .iter()
                .any(|(alias, connection)| held.task.connections.get(alias) != Some(connection))
            || parent
                .selectors
                .iter()
                .any(|(selector, target)| held.task.selectors.get(selector) != Some(target))
        {
            audit(AuthorizationAudit::Changed { phase });
            return Err("worker identity or inherited assignment does not match the parent".into());
        }
        Ok(grant)
    }
}

fn same_run(requested: &RunChoice, confirmed: &RunChoice) -> bool {
    requested.harness == confirmed.harness
        && requested.via.as_deref().unwrap_or("native")
            == confirmed.via.as_deref().unwrap_or("native")
        && requested.instance == confirmed.instance
        && requested.model == confirmed.model
        && requested.options == confirmed.options
}
