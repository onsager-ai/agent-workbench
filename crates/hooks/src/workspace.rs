//! Structured workspace hook for an authenticated assignment.
mod edits;

use crate::protocol::{Children, Harness, Request};
use policy::{
    engine::{AuthorizationAudit, AuthorizationCheck, AuthorizationPhase, Effect, Finding},
    Evidence, LayeredPolicy, Operation, OperationBinding,
};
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

/// The native host's snapshot of the one pending invocation. The effective
/// working directory must apply to every member of the request. If the host
/// cannot bind the request to one directory, this route is unavailable.
#[derive(Clone, Copy)]
pub struct WorkspaceInvocation<'a> {
    pub harness: WorkspaceHarness,
    pub event: &'a Map<String, Value>,
    pub cwd: &'a Path,
    pub task: &'a TaskBinding,
    pub policy: &'a LayeredPolicy,
}

/// The exact invocation and its complete list of policy-checked effects.
pub struct AuthorizedWorkspaceInvocation<'a> {
    invocation: WorkspaceInvocation<'a>,
    operations: Vec<OperationBinding>,
}

impl AuthorizedWorkspaceInvocation<'_> {
    pub fn invocation(&self) -> &WorkspaceInvocation<'_> {
        &self.invocation
    }

    pub fn operations(&self) -> &[OperationBinding] {
        &self.operations
    }

    /// Recheck policy on the exact approved operations at the point of
    /// commit. The executor must also revalidate native permissions and
    /// containment and hold the refreshed state stable through the effect.
    pub fn recheck(
        &self,
        current: &WorkspaceInvocation<'_>,
        mut audit: impl FnMut(AuthorizationAudit<'_>),
    ) -> Result<(), WorkspaceDenial> {
        let phase = AuthorizationPhase::Commit;
        if current.policy != self.invocation.policy {
            audit(AuthorizationAudit::PolicyChanged { phase });
            return Err(WorkspaceDenial::MissingAssignment);
        }
        if current.task != self.invocation.task {
            audit(AuthorizationAudit::Changed { phase });
            return Err(WorkspaceDenial::MissingAssignment);
        }
        if current.harness != self.invocation.harness
            || current.cwd.as_os_str() != self.invocation.cwd.as_os_str()
            || current.event != self.invocation.event
        {
            audit(AuthorizationAudit::Changed { phase });
            return Err(WorkspaceDenial::MissingContainment);
        }
        authorize_operations(current, &self.operations, phase, audit)
    }
}

/// Implement inside the trusted native dispatcher for a single pending
/// invocation. The dispatcher must prevent the session from making workspace
/// mutations through other tools or from falling back to an unguarded route
/// after a denial. Keep native permissions and existing hook guards in force.
pub trait WorkspaceExecutor {
    type Output;

    /// Obtain the current assignment for the authenticated caller, including
    /// the full parent role chain and assignment ceiling, and the enrolled
    /// policy snapshot. Refresh the binding on every invocation, including on
    /// resume. Read the event and cwd from the actual dispatcher and use them
    /// only to describe the pending operation. Event claims do not authenticate
    /// a session, role or assignment. This method must not perform any effect.
    fn authenticated_invocation(&self) -> Option<WorkspaceInvocation<'_>>;

    /// Receive policy diagnostics before effects. The callback must not
    /// change the pending request, assignment or permissions.
    fn audit_authorization(&self, _event: AuthorizationAudit<'_>) {}

    /// Commit the pending request itself. Before the first effect, verify that
    /// the assignment, enrolled policy and native permissions are still
    /// current and bind the session, checkout, cwd and all checked targets
    /// through execution. Refuse any changed target or operation, including
    /// aliases (links, mounts and case), protected metadata and unexpected
    /// writes. If the executor cannot enforce these constraints, return a
    /// denial before doing any work. An allow reply for later execution is
    /// insufficient. Native operation results, including execution failures,
    /// belong in `Output`. Use [AuthorizedWorkspaceInvocation::recheck]
    /// with the fresh invocation to report commit-time policy diagnostics.
    fn execute_contained(
        &self,
        approved: AuthorizedWorkspaceInvocation<'_>,
    ) -> Result<Self::Output, WorkspaceDenial>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceDenial {
    UnsupportedRequest,
    MalformedRequest,
    InvalidPath(PathError),
    MissingTarget,
    MissingAssignment,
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
            Self::MissingAssignment => {
                f.write_str("No current authenticated assignment for this workspace invocation.")
            }
            Self::MissingContainment => {
                f.write_str("The host cannot verify containment through the filesystem effect.")
            }
            Self::Policy(reason) => f.write_str(reason),
        }
    }
}

impl std::error::Error for WorkspaceDenial {}

/// Entry point for a trusted host that dispatches assigned workspace writes.
/// Policy checks every operation before control passes to the contained
/// executor. This does not issue a permit to an ordinary hook process.
pub fn execute_workspace<E: WorkspaceExecutor>(executor: &E) -> Result<E::Output, WorkspaceDenial> {
    let invocation = executor
        .authenticated_invocation()
        .filter(|invocation| invocation.task.valid())
        .ok_or(WorkspaceDenial::MissingAssignment)?;
    let audit = |event: AuthorizationAudit<'_>| executor.audit_authorization(event);
    let operations = invocation_operations(&invocation, audit)?;
    authorize_operations(&invocation, &operations, AuthorizationPhase::Initial, audit)?;
    executor.execute_contained(AuthorizedWorkspaceInvocation {
        invocation,
        operations,
    })
}

fn invocation_operations(
    invocation: &WorkspaceInvocation<'_>,
    audit: impl FnOnce(AuthorizationAudit<'_>),
) -> Result<Vec<OperationBinding>, WorkspaceDenial> {
    let WorkspaceInvocation {
        harness,
        event,
        cwd,
        task,
        ..
    } = *invocation;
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
    let targets = request_targets(native, &request, false)?;
    if task.native_read_only {
        let finding = Finding {
            source: "assignment.native_read_only".into(),
            effect: Effect::Deny,
            reason: "Native session is read-only.".into(),
        };
        audit(AuthorizationAudit::Finding {
            phase: AuthorizationPhase::Initial,
            check: AuthorizationCheck::Invocation,
            finding: &finding,
        });
        return Err(WorkspaceDenial::Policy(finding.reason));
    }
    let workspace = Workspace::open(&task.workspace, cwd).map_err(WorkspaceDenial::InvalidPath)?;
    resolve_operations(&workspace, targets)
}

fn authorize_operations(
    invocation: &WorkspaceInvocation<'_>,
    operations: &[OperationBinding],
    phase: AuthorizationPhase,
    mut audit: impl FnMut(AuthorizationAudit<'_>),
) -> Result<(), WorkspaceDenial> {
    for (index, binding) in operations.iter().enumerate() {
        let Identity::Workspace { path, .. } = &binding.target.identity else {
            unreachable!("workspace resolution only returns workspace resources");
        };
        let proof = WorkspaceProof {
            absolute_request: path.clone(),
            verified: true,
        };
        let operation = Operation {
            selector: None,
            binding: binding.clone(),
            workspace_proof: Some(proof),
            child: None,
            evidence: Evidence::default(),
        };
        let decision = invocation
            .policy
            .authorize_with_finding(invocation.task, &operation);
        let finding = match &decision {
            Ok((_, finding)) | Err(finding) => finding,
        };
        audit(AuthorizationAudit::Finding {
            phase,
            check: AuthorizationCheck::Operation(index),
            finding,
        });
        if let Err(finding) = decision {
            return Err(WorkspaceDenial::Policy(finding.reason));
        }
    }
    Ok(())
}

/// Preflight only. These bindings describe resolved paths, without assignment
/// authority or a guarantee that the native effect will use those paths.
pub(crate) fn preflight(
    harness: Harness,
    request: &Request,
    workspace: &Workspace<'_>,
) -> Result<Vec<OperationBinding>, WorkspaceDenial> {
    let targets = request_targets(harness, request, true)?;
    // The native harness can interpret a leading tilde as a home directory.
    if targets.iter().any(|target| target.path.starts_with('~')) {
        return Err(WorkspaceDenial::InvalidPath(PathError::UnsafePath));
    }
    resolve_operations(workspace, targets)
}

fn request_targets(
    harness: Harness,
    request: &Request,
    allow_reads: bool,
) -> Result<Vec<edits::Target>, WorkspaceDenial> {
    let mut targets = Vec::new();
    let mut visited = 0;
    collect_targets(harness, request, allow_reads, 0, &mut visited, &mut targets)?;
    Ok(targets)
}

fn resolve_operations(
    workspace: &Workspace<'_>,
    targets: Vec<edits::Target>,
) -> Result<Vec<OperationBinding>, WorkspaceDenial> {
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
    Ok(operations)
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
    allow_reads: bool,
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
        Children::None if allow_reads && harness == Harness::Claude && request.tool == "Read" => {
            targets.push(read_target(&request.input)?);
            Ok(())
        }
        Children::None => edits::targets(harness, request, targets),
        Children::Batch { requests, field } => {
            if request.tool.contains("__") {
                return Err(WorkspaceDenial::UnsupportedRequest);
            }
            // A native batch on this route shares one executor and cwd.
            // Reject member metadata the generic hook parser would ignore.
            let plain_batch = request
                .input
                .as_object()
                .filter(|input| input.len() == 1)
                .and_then(|input| input.get(field))
                .and_then(Value::as_array)
                .is_some_and(|members| {
                    members
                        .iter()
                        .all(|member| member.as_object().is_some_and(|fields| fields.len() == 2))
                });
            if !plain_batch || requests.is_empty() {
                return Err(WorkspaceDenial::MalformedRequest);
            }
            for child in &requests {
                collect_targets(harness, child, allow_reads, depth + 1, visited, targets)?;
            }
            Ok(())
        }
        Children::Wrapped { .. } => Err(WorkspaceDenial::UnsupportedRequest),
    }
}

fn read_target(input: &Value) -> Result<edits::Target, WorkspaceDenial> {
    let input = input.as_object().ok_or(WorkspaceDenial::MalformedRequest)?;
    if !input.iter().all(|(key, value)| match key.as_str() {
        "file_path" | "pages" => value.is_string(),
        "limit" | "offset" => value.as_u64().is_some(),
        _ => false,
    }) {
        return Err(WorkspaceDenial::MalformedRequest);
    }
    let path = input
        .get("file_path")
        .and_then(Value::as_str)
        .ok_or(WorkspaceDenial::MalformedRequest)?;
    Ok(edits::Target {
        path: path.into(),
        action: "read",
        must_exist: true,
    })
}
