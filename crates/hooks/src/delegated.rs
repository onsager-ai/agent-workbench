//! Contained workspace dispatch for a session with a bound delegation.

use crate::{
    contained::{self, ContainedHost, ContainedIoError},
    protocol::Harness,
    workspace::{WorkspaceDenial, WorkspaceInvocation},
};
use policy::{
    engine::{AuthorizationAudit, AuthorizationPhase},
    BoundDelegation, HeldChild, LayeredPolicy, Operation, PreparedDelegation, TaskBinding,
};
use std::fs::File;

/// Live host evidence for the dispatch that authorized this worker.
pub struct CurrentDelegation<'a> {
    pub parent: &'a TaskBinding,
    pub dispatch: &'a Operation,
    pub child: &'a HeldChild,
}

/// Trusted native dispatcher for a single pending request from a delegated
/// worker. The containment and native permission requirements of
/// [`ContainedHost`] apply throughout this call.
pub trait DelegatedHost: ContainedHost {
    /// Refresh the parent and held child from native session state and the
    /// assignment approval from its authority. The dispatch describes the
    /// original delegation with current approval, and the child includes the
    /// actual run and inherited assignment. Keep the worker held and serialize
    /// revocation through the effect. Event fields supply none of this evidence.
    fn current_delegation(&self) -> Option<CurrentDelegation<'_>>;
}

/// A transaction held by the trusted native dispatcher for one call.
///
/// Implement this on the exclusive transaction guard. Acquire it before
/// refreshing the authenticated session, assignment and approval. Keep the
/// child held and serialize changes to that state, revocation, native
/// permissions and guards through the call. The containment requirements of
/// [`ContainedHost::isolated_root`] also apply. The host must prevent any
/// other write route and settle each request without replay.
pub trait NativeTransaction {
    /// Receive policy diagnostics while the transaction is held. This
    /// callback must not change the pending invocation or its authority.
    fn audit_authorization(&self, _event: AuthorizationAudit<'_>) {}

    /// The current enrolled policy.
    fn policy(&self) -> &LayeredPolicy;

    /// Resolve the authenticated held child, its parent and the original
    /// dispatch with fresh assignment approval. Use native and authority
    /// state for this evidence.
    fn current_delegation(&self) -> Option<CurrentDelegation<'_>>;

    /// Describe the actual pending request and its effective cwd. The
    /// authenticated task and policy must come from current host state.
    fn pending_invocation(&self) -> Option<WorkspaceInvocation<'_>>;

    /// Confirm this exact request is still pending and recheck native
    /// permissions, existing guards and exclusive isolation before the file
    /// effect. This check must not perform the request or alter the workspace.
    fn revalidate_pending(
        &self,
        invocation: &WorkspaceInvocation<'_>,
    ) -> Result<(), WorkspaceDenial>;
}

/// In-process binding for a single native child and its original checkout.
/// Contained native sessions currently require Linux.
#[derive(Debug)]
pub struct NativeSession {
    binding: BoundDelegation,
    root: File,
}

impl NativeSession {
    /// Borrow the same session binding for a delegated service call.
    /// The service must still refresh authority inside its transaction.
    pub fn binding(&self) -> &BoundDelegation {
        &self.binding
    }

    /// Bind the actual held launch using fresh authenticated state. Supply
    /// the original directory descriptor from the host's isolated launch.
    /// A matching descriptor alone does not establish isolation.
    pub fn bind(
        prepared: PreparedDelegation,
        root: File,
        transaction: &mut impl NativeTransaction,
    ) -> Result<Self, WorkspaceDenial> {
        let current = transaction
            .current_delegation()
            .ok_or(WorkspaceDenial::MissingAssignment)?;
        let binding = transaction
            .policy()
            .bind_delegation(
                prepared,
                current.parent,
                current.dispatch,
                current.child.clone(),
            )
            .map_err(WorkspaceDenial::Policy)?;
        let session = Self { binding, root };
        session.verify_root()?;
        Ok(session)
    }

    /// Reauthorize a held child after an interruption. Only resume it while
    /// the same host transaction is still held. Each pending edit must also
    /// be authorized with its own current transaction.
    pub fn resume(&self, transaction: &mut impl NativeTransaction) -> Result<(), WorkspaceDenial> {
        let current = transaction
            .current_delegation()
            .ok_or(WorkspaceDenial::MissingAssignment)?;
        transaction
            .policy()
            .resume_delegation_audited(
                &self.binding,
                current.parent,
                current.dispatch,
                current.child,
                AuthorizationPhase::Initial,
                |event| transaction.audit_authorization(event),
            )
            .map_err(WorkspaceDenial::Policy)?;
        self.verify_root()
    }

    /// Execute the current pending edit synchronously under the transaction.
    /// The host must keep the worker held on denial and treat both the
    /// denial and any I/O result as final for this request.
    pub fn execute(
        &self,
        transaction: &mut impl NativeTransaction,
    ) -> Result<Result<(), ContainedIoError>, WorkspaceDenial> {
        self.verify_root()?;
        execute(
            &NativeDispatch {
                session: self,
                transaction,
            },
            &self.binding,
        )
    }

    #[cfg(target_os = "linux")]
    fn verify_root(&self) -> Result<(), WorkspaceDenial> {
        let workspace = &self.binding.task().workspace;
        resources::workspace::Workspace::open(workspace, workspace)
            .map_err(WorkspaceDenial::InvalidPath)?;
        contained::verify_root(&self.root, workspace)
    }

    #[cfg(not(target_os = "linux"))]
    fn verify_root(&self) -> Result<(), WorkspaceDenial> {
        Err(WorkspaceDenial::MissingContainment)
    }
}

struct NativeDispatch<'a, T> {
    session: &'a NativeSession,
    transaction: &'a T,
}

impl<T: NativeTransaction> ContainedHost for NativeDispatch<'_, T> {
    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
        self.transaction
            .pending_invocation()
            .filter(|invocation| invocation.policy == self.transaction.policy())
    }

    fn isolated_root(&self) -> Option<&File> {
        Some(&self.session.root)
    }

    fn audit_authorization(&self, event: AuthorizationAudit<'_>) {
        self.transaction.audit_authorization(event);
    }

    fn revalidate(&self, invocation: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial> {
        self.transaction.revalidate_pending(invocation)
    }
}

impl<T: NativeTransaction> DelegatedHost for NativeDispatch<'_, T> {
    fn current_delegation(&self) -> Option<CurrentDelegation<'_>> {
        self.transaction.current_delegation()
    }
}

/// Check the host-retained binding against the live delegation and execute
/// the native request through containment. The result is final for the
/// pending request. A host must keep the worker held on denial and must never
/// replay the request on another route.
pub fn execute<H: DelegatedHost>(
    host: &H,
    binding: &BoundDelegation,
) -> Result<Result<(), ContainedIoError>, WorkspaceDenial> {
    let invocation = host
        .authenticated_invocation()
        .ok_or(WorkspaceDenial::MissingAssignment)?;
    verify(host, binding, &invocation, AuthorizationPhase::Initial)?;
    contained::execute(&Dispatch {
        host,
        binding,
        invocation,
    })
}

fn verify(
    host: &impl DelegatedHost,
    binding: &BoundDelegation,
    invocation: &WorkspaceInvocation<'_>,
    phase: AuthorizationPhase,
) -> Result<(), WorkspaceDenial> {
    let current = host
        .current_delegation()
        .ok_or(WorkspaceDenial::MissingAssignment)?;
    if invocation.task != &current.child.task
        || Harness::parse(&current.child.run.settings.harness).map(Into::into)
            != Some(invocation.harness)
    {
        host.audit_authorization(AuthorizationAudit::Changed { phase });
        return Err(WorkspaceDenial::MissingAssignment);
    }
    invocation
        .policy
        .resume_delegation_audited(
            binding,
            current.parent,
            current.dispatch,
            current.child,
            phase,
            |event| host.audit_authorization(event),
        )
        .map_err(WorkspaceDenial::Policy)
}

struct Dispatch<'a, H> {
    host: &'a H,
    binding: &'a BoundDelegation,
    invocation: WorkspaceInvocation<'a>,
}

impl<H: DelegatedHost> ContainedHost for Dispatch<'_, H> {
    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>> {
        Some(self.invocation)
    }

    fn isolated_root(&self) -> Option<&File> {
        self.host.isolated_root()
    }

    fn audit_authorization(&self, event: AuthorizationAudit<'_>) {
        self.host.audit_authorization(event);
    }

    fn revalidate(&self, invocation: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial> {
        let phase = AuthorizationPhase::Commit;
        self.host.revalidate(invocation)?;
        let current = self
            .host
            .authenticated_invocation()
            .ok_or(WorkspaceDenial::MissingAssignment)?;
        if current.harness != invocation.harness
            || current.cwd != invocation.cwd
            || current.event != invocation.event
        {
            self.audit_authorization(AuthorizationAudit::Changed { phase });
            return Err(WorkspaceDenial::MissingContainment);
        }
        // Both checks require the same bound task and enrolled policy digest.
        verify(self.host, self.binding, &current, phase)
    }
}
