//! Structured workspace hook for an authenticated assignment.
mod edits;

use crate::protocol::{Children, Harness, Request};
use policy::{Decision, Evidence, LayeredPolicy, Operation, OperationBinding};
use resources::{
    workspace::{PathError, Workspace},
    Identity, Resource, TaskBinding, WorkspaceProof,
};
use serde_json::{Map, Value};
use std::{fmt, path::Path};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceHarness {
    Claude,
    Codex,
    Antigravity,
    Copilot,
}

impl From<Harness> for WorkspaceHarness {
    fn from(harness: Harness) -> Self {
        match harness {
            Harness::Claude => Self::Claude,
            Harness::Codex => Self::Codex,
            Harness::Antigravity => Self::Antigravity,
            Harness::Copilot => Self::Copilot,
        }
    }
}

/// Evidence from the native executor or independently enforced host boundary.
/// The implementation must attest to this exact invocation and authenticated
/// session, keeping the checkout, cwd, operation and target identities bound
/// through the effect. It must prevent symlink and hardlink races, aliases
/// (including mount and case aliases), protected metadata writes, and writes
/// outside the checked operations. A writable checkout or a path preflight
/// alone cannot provide this contract.
///
/// This method only checks an existing guarantee. It must never perform work,
/// grant access, or enable an unguarded native invocation.
pub trait CommitContainment {
    fn covers(
        &self,
        task: &TaskBinding,
        harness: WorkspaceHarness,
        event: &Map<String, Value>,
        cwd: &Path,
        operations: &[OperationBinding],
    ) -> bool;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceDenial {
    UnsupportedRequest,
    MalformedRequest,
    InvalidPath(PathError),
    MissingTarget,
    MissingContainment,
    Policy(String),
}

impl fmt::Display for WorkspaceDenial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedRequest => {
                f.write_str("Structured filesystem operation is unsupported.")
            }
            Self::MalformedRequest => {
                f.write_str("Could not verify the structured filesystem request.")
            }
            Self::InvalidPath(PathError::OutsideWorkspace) => {
                f.write_str("Filesystem target is outside the assigned checkout.")
            }
            Self::InvalidPath(PathError::UnsafePath) => {
                f.write_str("Filesystem target is protected, aliased, or invalid.")
            }
            Self::InvalidPath(PathError::Unavailable) => {
                f.write_str("Could not verify filesystem target identity on this host.")
            }
            Self::MissingTarget => {
                f.write_str("The requested edit or removal requires an existing file.")
            }
            Self::MissingContainment => {
                f.write_str("The host cannot verify containment through the filesystem effect.")
            }
            Self::Policy(reason) => f.write_str(reason),
        }
    }
}

impl std::error::Error for WorkspaceDenial {}

/// Checks a real PreToolUse envelope with a fresh authenticated task binding.
/// `cwd` is the effective working directory obtained from the trusted host,
/// including any native working-directory selection. The payload's cwd, role,
/// identity and permission claims supply no authority.
///
/// Invoke for assigned structured filesystem requests, including whole batches.
/// Success means the request passed this check and may continue through the
/// same guarded native executor and its normal permissions. A denial applies to
/// the entire request, before any member runs. Keep the existing hook guards.
pub fn authorize(
    harness: WorkspaceHarness,
    event: &Map<String, Value>,
    cwd: &Path,
    task: &TaskBinding,
    policy: &LayeredPolicy,
    host: Option<&dyn CommitContainment>,
) -> Result<(), WorkspaceDenial> {
    let native = match harness {
        WorkspaceHarness::Claude => Harness::Claude,
        WorkspaceHarness::Codex => Harness::Codex,
        WorkspaceHarness::Antigravity => Harness::Antigravity,
        WorkspaceHarness::Copilot => return Err(WorkspaceDenial::UnsupportedRequest),
    };
    if native.hook_event(event) != Some("PreToolUse") {
        return Err(WorkspaceDenial::UnsupportedRequest);
    }
    let request = native
        .request(event)
        .map_err(|_| WorkspaceDenial::MalformedRequest)?
        .ok_or(WorkspaceDenial::MalformedRequest)?;
    let mut targets = Vec::new();
    let mut visited = 0;
    collect_targets(native, &request, 0, &mut visited, &mut targets)?;
    let host = host.ok_or(WorkspaceDenial::MissingContainment)?;
    let workspace = Workspace::open(&task.workspace, cwd).map_err(WorkspaceDenial::InvalidPath)?;
    let mut operations = Vec::new();
    for target in targets {
        let resolved = workspace
            .file(&target.path)
            .map_err(WorkspaceDenial::InvalidPath)?;
        if target.must_exist && !resolved.exists {
            return Err(WorkspaceDenial::MissingTarget);
        }
        for parent in resolved.missing_parents {
            operations.push(operation("create", parent));
        }
        operations.push(operation(target.action, resolved.file));
    }

    if !host.covers(task, harness, event, cwd, &operations) {
        return Err(WorkspaceDenial::MissingContainment);
    }
    for binding in operations {
        let Identity::Workspace { path, .. } = &binding.target.identity else {
            unreachable!("workspace resolution only returns workspace resources");
        };
        let proof = WorkspaceProof {
            absolute_request: path.clone(),
            verified: true,
        };
        let operation = Operation {
            selector: None,
            binding,
            workspace_proof: Some(proof),
            child: None,
            evidence: Evidence::default(),
        };
        if let Decision::Deny(reason) = policy.authorize(task, &operation) {
            return Err(WorkspaceDenial::Policy(reason));
        }
    }
    Ok(())
}

fn operation(action: &str, target: Resource) -> OperationBinding {
    OperationBinding {
        action: action.into(),
        target,
        digest: None,
        source: None,
    }
}

fn collect_targets(
    harness: Harness,
    request: &Request,
    depth: usize,
    visited: &mut usize,
    targets: &mut Vec<edits::Target>,
) -> Result<(), WorkspaceDenial> {
    *visited += 1;
    if depth > 12 || *visited > 256 {
        return Err(WorkspaceDenial::MalformedRequest);
    }
    match request
        .children(harness)
        .map_err(|_| WorkspaceDenial::MalformedRequest)?
    {
        Children::None => edits::targets(harness, request, targets),
        Children::Batch { requests, .. } if !requests.is_empty() => {
            for child in &requests {
                collect_targets(harness, child, depth + 1, visited, targets)?;
            }
            Ok(())
        }
        Children::Batch { .. } => Err(WorkspaceDenial::MalformedRequest),
        Children::Wrapped { .. } => Err(WorkspaceDenial::UnsupportedRequest),
    }
}
