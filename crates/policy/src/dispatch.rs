//! Point-of-use policy enforcement for trusted, embedded service integrations.
//!
//! A registered host adapter authenticates the session and inspects the actual
//! invocation. Tool arguments, policy files and remote callers cannot supply
//! an adapter or its observations directly.

use crate::engine::{
    AuthorizationAudit, AuthorizationCheck, AuthorizationPhase, Effect as Disposition, Finding,
};
use crate::{
    BoundDelegation, Effect, HeldChild, Identity, LayeredPolicy, Operation, OperationBinding,
    TaskBinding,
};
use std::fmt;

/// A complete, authoritative view of one invocation. Each downstream
/// operation with its own action and target must be a member of the batch.
/// Also report effect classes on the operations that cause them.
pub struct ServiceObservation {
    /// Opaque identity of the actual invocation contents, including any
    /// arguments or payloads that do not appear in the operation bindings.
    /// It must change when those contents change.
    pub request_version: String,
    pub policy: LayeredPolicy,
    pub task: TaskBinding,
    pub operations: Vec<Operation>,
    /// Required for a delegated session. The adapter may omit this only for
    /// an authenticated root task or when the delegation could not be read.
    pub delegation: Option<CurrentDelegation>,
}

/// Current authority for the delegation that launched the requesting session.
#[derive(Clone)]
pub struct CurrentDelegation {
    pub parent: TaskBinding,
    /// The original assignment dispatch with current approval from its authority.
    pub dispatch: Operation,
    pub child: HeldChild,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DispatchError {
    /// The host could not inspect or safely commit the complete invocation.
    /// No submitted effect has been performed.
    Unavailable(String),
    Denied {
        /// Zero-based position in the inspected operation list.
        operation: usize,
        reason: String,
    },
    /// The invocation, authenticated assignment, or enrolled policy changed.
    Changed,
    /// The destination may have performed an effect. Reconcile before repeating it.
    OutcomeUnknown,
}

impl fmt::Display for DispatchError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(reason) => write!(formatter, "service unavailable: {reason}"),
            Self::Denied { operation, reason } => {
                write!(formatter, "service operation {operation} denied: {reason}")
            }
            Self::Changed => {
                formatter.write_str("service request, assignment or policy changed before commit")
            }
            Self::OutcomeUnknown => {
                formatter.write_str("service outcome unknown; reconcile before repeating")
            }
        }
    }
}

impl std::error::Error for DispatchError {}

/// The CI service must enforce this cap against the canonical original job and
/// artifact, across sessions and harnesses.
#[derive(Debug)]
pub struct RetryLimit {
    binding: OperationBinding,
    max_retries: u32,
}

impl RetryLimit {
    pub fn binding(&self) -> &OperationBinding {
        &self.binding
    }

    /// Maximum number of retries, excluding the original attempt.
    pub fn max_retries(&self) -> u32 {
        self.max_retries
    }
}

/// The checked limits passed directly to the consuming service transaction.
pub struct CommitChecks<'a> {
    retry_limits: &'a [RetryLimit],
}

impl CommitChecks<'_> {
    pub fn retry_limits(&self) -> &[RetryLimit] {
        self.retry_limits
    }
}

/// Implement in the host that actually controls the destination effect.
///
/// Both observations must come from authenticated sources, including current
/// enrolled policy, assignment, service identity, CI verdicts and approvals.
/// Authenticate the task's ancestry from the assignment authority. For a
/// delegated session, refresh the parent, approval and held child (including
/// the actual run and inherited assignment) from their authorities.
/// Inspect the actual request and every affected target. Return Unavailable
/// for incomplete coverage, including wrappers whose downstream operations
/// are opaque or operations requiring workspace or child-session enforcement.
/// For a requested installer rollback, authenticate the recorded, previously
/// verified restoration target and bind its digest to the operation.
/// When the destination may already have performed an effect, return
/// OutcomeUnknown until the service reconciles it.
pub trait ServiceAdapter {
    type Request: ?Sized;
    type Receipt;
    type Commit<'a>: ServiceCommit<Receipt = Self::Receipt>
    where
        Self: 'a;

    /// Inspect without performing any submitted effects.
    fn observe(&mut self, request: &Self::Request) -> Result<ServiceObservation, DispatchError>;

    /// Receive initial policy diagnostics before entering the transaction.
    /// This callback must not affect the pending invocation or its authority.
    fn audit_authorization(&self, _event: AuthorizationAudit<'_>) {}

    /// Enter the service's commit boundary without performing submitted effects.
    /// Dropping the returned handle must leave the invocation unapplied.
    fn prepare_commit<'a>(
        &'a mut self,
        request: &'a Self::Request,
    ) -> Result<Self::Commit<'a>, DispatchError>;
}

/// The destination's transaction or equivalent conditional-write boundary.
/// Implementations must hold the observed request, assignment, policy, and
/// evidence, including delegation and its approval, stable through execution,
/// or have the authority reject a stale observation before the first submitted
/// effect. A second unguarded read followed by an unconditional write cannot
/// implement this contract.
pub trait ServiceCommit {
    type Receipt;

    /// Fresh observation of the complete invocation inside the commit boundary.
    fn observation(&self) -> &ServiceObservation;

    /// Receive commit-time policy diagnostics while the transaction is held.
    /// This callback must not affect the pending invocation or its authority.
    fn audit_authorization(&self, _event: AuthorizationAudit<'_>) {}

    /// Execute only this invocation. Before the first submitted effect, the
    /// owning authorities must atomically reserve all bounded retries and
    /// exclusively claim any one-use approvals for their exact effects. A
    /// failed reservation or claim must withhold the entire invocation.
    /// The CI service must use its current shared counts and apply each cap
    /// to the canonical job and artifact, including all retries in this call.
    ///
    /// Installer recovery may restore only the pre-transaction installation.
    /// A requested rollback is a separate operation whose target is the
    /// service's recorded, previously verified installation.
    ///
    /// The destination owns execution and reconciliation. Return OutcomeUnknown
    /// if an effect may have happened and no definitive receipt is available.
    fn execute(self, checks: CommitChecks<'_>) -> Result<Self::Receipt, DispatchError>;
}

/// Enforce policy for an authenticated root task and apply the inspected
/// invocation through its trusted service.
pub fn dispatch<A: ServiceAdapter>(
    adapter: &mut A,
    request: &A::Request,
) -> Result<A::Receipt, DispatchError> {
    dispatch_checked(adapter, request, None)
}

/// Enforce policy for the delegated session using its host-retained binding.
/// Keep the session held on denial and treat the result as final for the
/// pending request.
pub fn dispatch_delegated<A: ServiceAdapter>(
    adapter: &mut A,
    request: &A::Request,
    binding: &BoundDelegation,
) -> Result<A::Receipt, DispatchError> {
    dispatch_checked(adapter, request, Some(binding))
}

fn dispatch_checked<A: ServiceAdapter>(
    adapter: &mut A,
    request: &A::Request,
    binding: Option<&BoundDelegation>,
) -> Result<A::Receipt, DispatchError> {
    let initial = adapter.observe(request)?;
    let mut audit = |event: AuthorizationAudit<'_>| adapter.audit_authorization(event);
    check_delegation(&initial, binding, AuthorizationPhase::Initial, &mut audit)?;
    authorize_batch(&initial, AuthorizationPhase::Initial, audit)?;

    let commit = adapter.prepare_commit(request)?;
    let current = commit.observation();
    let phase = AuthorizationPhase::Commit;
    let mut audit = |event: AuthorizationAudit<'_>| commit.audit_authorization(event);
    if !same_request(&initial, current) {
        audit(AuthorizationAudit::Changed { phase });
        return Err(DispatchError::Changed);
    }
    check_delegation(current, binding, phase, &mut audit)?;
    let retry_limits = authorize_batch(current, phase, &mut audit)?;
    // resume_delegation already compares both policies to the bound digest.
    if binding.is_none()
        && initial
            .policy
            .digest()
            .map_err(DispatchError::Unavailable)?
            != current
                .policy
                .digest()
                .map_err(DispatchError::Unavailable)?
    {
        audit(AuthorizationAudit::PolicyChanged { phase });
        return Err(DispatchError::Changed);
    }
    commit.execute(CommitChecks {
        retry_limits: &retry_limits,
    })
}

fn check_delegation(
    observation: &ServiceObservation,
    binding: Option<&BoundDelegation>,
    phase: AuthorizationPhase,
    mut audit: impl FnMut(AuthorizationAudit<'_>),
) -> Result<(), DispatchError> {
    let Some(binding) = binding else {
        if observation.delegation.is_some() || !observation.task.ancestors.is_empty() {
            return Err(DispatchError::Unavailable(
                "delegated service invocation requires a bound delegation".into(),
            ));
        }
        return Ok(());
    };
    let current = observation.delegation.as_ref().ok_or_else(|| {
        DispatchError::Unavailable("current delegation authority is missing".into())
    })?;
    if observation.task != current.child.task {
        audit(AuthorizationAudit::Changed { phase });
        return Err(DispatchError::Unavailable(
            "service task differs from the held child assignment".into(),
        ));
    }
    observation
        .policy
        .resume_delegation_audited(
            binding,
            &current.parent,
            &current.dispatch,
            &current.child,
            phase,
            audit,
        )
        .map_err(DispatchError::Unavailable)
}

fn same_request(initial: &ServiceObservation, current: &ServiceObservation) -> bool {
    initial.request_version == current.request_version
        && initial.task == current.task
        && initial.operations.len() == current.operations.len()
        && initial
            .operations
            .iter()
            .zip(&current.operations)
            .all(|(left, right)| {
                left.binding == right.binding
                    && left.selector == right.selector
                    && left.evidence.observed_effects == right.evidence.observed_effects
            })
}

fn authorize_batch(
    observation: &ServiceObservation,
    phase: AuthorizationPhase,
    mut audit: impl FnMut(AuthorizationAudit<'_>),
) -> Result<Vec<RetryLimit>, DispatchError> {
    if observation.request_version.is_empty() || observation.operations.is_empty() {
        return Err(DispatchError::Unavailable(
            "missing invocation or operations".into(),
        ));
    }

    let mut retry_limits: Vec<RetryLimit> = Vec::new();
    for (index, operation) in observation.operations.iter().enumerate() {
        if !matches!(
            operation.binding.target.identity,
            Identity::Object { .. } | Identity::Proposal { .. }
        ) || operation.binding.action == "delegate"
            || operation.binding.target.type_name == "agent.assignment"
            || operation.child.is_some()
            || operation.workspace_proof.is_some()
        {
            return Err(DispatchError::Unavailable(format!(
                "service operation {index} requires a different enforcement adapter"
            )));
        }
        if operation
            .evidence
            .observed_effects
            .iter()
            .any(|effect| matches!(effect, Effect::Other(_)))
        {
            return Err(DispatchError::Unavailable(format!(
                "service operation {index} has an unsupported effect"
            )));
        }
        if operation.binding.target.type_name == "awb.installation"
            && operation.binding.action == "rollback"
            && operation.binding.digest.is_none()
        {
            return Err(DispatchError::Unavailable(format!(
                "service operation {index} lacks the recorded rollback digest"
            )));
        }

        let mut report = |finding: &Finding| {
            audit(AuthorizationAudit::Finding {
                phase,
                check: AuthorizationCheck::Operation(index),
                finding,
            });
        };
        let (permit, grant) = observation
            .policy
            .authorize_with_finding(&observation.task, operation)
            .map_err(|finding| {
                report(&finding);
                DispatchError::Denied {
                    operation: index,
                    reason: finding.reason,
                }
            })?;
        if let Some(max_retries) = permit.limit {
            // The catalog permits at most one retry of the assigned job and
            // artifact. A batch cannot spend that allowance twice, even when
            // the same job was addressed through different policy selectors.
            if retry_limits.iter().any(|prior| {
                prior.binding.target == permit.binding.target
                    && prior.binding.digest == permit.binding.digest
            }) {
                let finding = Finding {
                    source: "dispatch.duplicate_retry".into(),
                    effect: Disposition::Deny,
                    reason: "duplicate retry exceeds the shared operation limit".into(),
                };
                report(&finding);
                return Err(DispatchError::Denied {
                    operation: index,
                    reason: finding.reason,
                });
            }
            retry_limits.push(RetryLimit {
                binding: permit.binding,
                max_retries,
            });
        }
        report(&grant);
    }
    Ok(retry_limits)
}
