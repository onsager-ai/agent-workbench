//! Contained workspace dispatch for a session with a bound delegation.

use crate::{
    contained::{self, ContainedHost, ContainedIoError},
    protocol::Harness,
    workspace::{WorkspaceDenial, WorkspaceInvocation},
};
use policy::{BoundDelegation, HeldChild, Operation, TaskBinding};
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
    verify(host, binding, &invocation)?;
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
) -> Result<(), WorkspaceDenial> {
    let current = host
        .current_delegation()
        .ok_or(WorkspaceDenial::MissingAssignment)?;
    if invocation.task != &current.child.task
        || Harness::parse(&current.child.run.settings.harness).map(Into::into)
            != Some(invocation.harness)
    {
        return Err(WorkspaceDenial::MissingAssignment);
    }
    invocation
        .policy
        .resume_delegation(binding, current.parent, current.dispatch, current.child)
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

    fn revalidate(&self, invocation: &WorkspaceInvocation<'_>) -> Result<(), WorkspaceDenial> {
        self.host.revalidate(invocation)?;
        let current = self
            .host
            .authenticated_invocation()
            .ok_or(WorkspaceDenial::MissingAssignment)?;
        if current.harness != invocation.harness
            || current.cwd != invocation.cwd
            || current.event != invocation.event
        {
            return Err(WorkspaceDenial::MissingContainment);
        }
        // Both checks require the same bound task and enrolled policy digest.
        verify(self.host, self.binding, &current)
    }
}
