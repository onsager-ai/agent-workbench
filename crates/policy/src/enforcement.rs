//! Enforcement over authenticated assignments and point-of-use adapter observations.
use resources::{
    matches_target, matches_workspace_target, validate_layer_declarations, Catalog, Definition,
};
pub use resources::{
    Access, Branch, Effect, Identity, Resource, Scope, TaskBinding, TaskTarget, TrustedConnection,
    WorkspaceProof,
};
use schema::{Deny, Grant, TASK_BUILD, TASK_PULL_REQUEST};
pub use schema::{PolicyLayer, Target};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[path = "delegation.rs"]
mod delegation;
pub use delegation::*;
#[path = "responsibilities.rs"]
mod responsibilities;
pub use responsibilities::*;

/// Authenticated source identity. Branch labels alone cannot identify a revision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    pub repository: TrustedConnection,
    pub revision: String,
    pub base: String,
    pub base_revision: String,
    pub author: Actor,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Actor {
    pub principal: String,
    pub assignment_tree: String,
}

/// The write as observed at its destination. Digest describes the actual bytes,
/// build artifact or manifest, never a claimed digest in tool arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperationBinding {
    pub action: String,
    pub target: Resource,
    pub digest: Option<String>,
    pub source: Option<Source>,
}

impl OperationBinding {
    // A named alias of a task-bound target has the same revision requirements.
    fn check_revision(
        &self,
        task: &TaskBinding,
        definition: &Definition,
        revision: Option<&str>,
    ) -> Result<(), String> {
        if self
            .digest
            .as_deref()
            .is_some_and(|value| !schema::valid_digest(value))
        {
            return Err("invalid observed digest".into());
        }
        if definition.selector == resources::Selector::Artifact && self.digest.is_none() {
            return Err("artifact digest is missing".into());
        }
        for (selector, bound) in &task.selectors {
            if bound.resource != self.target {
                continue;
            }
            if (matches!(selector.as_str(), TASK_BUILD | TASK_PULL_REQUEST)
                && bound
                    .revision
                    .as_deref()
                    .is_none_or(|r| r.trim().is_empty()))
                || (selector == TASK_BUILD && bound.digest.is_none())
                || bound
                    .revision
                    .as_deref()
                    .is_some_and(|r| revision != Some(r))
                || bound
                    .digest
                    .as_ref()
                    .is_some_and(|digest| self.digest.as_ref() != Some(digest))
            {
                return Err(
                    "observed revision or digest differs from the authenticated task binding"
                        .into(),
                );
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewProof {
    pub binding: OperationBinding,
    pub reviewer: Actor,
    pub publisher: Actor,
    /// The trusted project source attests independent approval, either directly
    /// or from a protected merge that maps the reviewed head to this revision.
    pub current_independent_approval: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiProof {
    pub binding: OperationBinding,
    /// Immutable definitions selected by current protected project policy.
    pub required: BTreeMap<String, String>,
    /// Immutable definitions that actually completed successfully for this binding.
    pub successful: BTreeMap<String, String>,
    pub skipped: BTreeSet<String>,
    /// The CI adapter verified the source and prior-policy review of any check changes.
    pub current_protected_policy: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetryState {
    pub binding: OperationBinding,
    pub used: u32,
    /// CI owns an atomic limit shared across sessions for this job and artifact.
    /// An enforcing adapter must pass the returned limit to that same service.
    pub atomic_limit_supported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftApproval {
    pub binding: OperationBinding,
    pub approver: Actor,
    pub publisher: Actor,
    pub current: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegationRequest {
    pub role: String,
    pub scope: String,
    pub workspace: std::path::PathBuf,
    pub ceiling: Vec<Access>,
    /// The launch adapter can bind the resulting session to this ceiling,
    /// credentials and role independently of the dispatcher.
    pub isolated_launch_supported: bool,
    pub native_read_only_supported: bool,
}

/// Current independent assignment-authority approval for the named parent,
/// task and child scope. Role names or tool arguments cannot supply this record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegationApproval {
    pub authority: String,
    pub task_id: String,
    pub parent_session: String,
    pub parent_role: String,
    pub role: String,
    pub scope: String,
    pub workspace: std::path::PathBuf,
    pub ceiling: Vec<Access>,
    /// The authority confirmed that the user approved this exact assignment
    /// and has neither revoked nor expired that approval.
    pub current_user_approval: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizedChild {
    pub authority: String,
    pub task_id: String,
    pub parent_session: String,
    pub assignment_tree: String,
    pub role: String,
    pub scope: String,
    pub workspace: std::path::PathBuf,
    pub ancestors: Vec<String>,
    pub ceiling: Vec<Access>,
    pub read_only: bool,
}

impl AuthorizedChild {
    /// Verify the authenticated result from the isolated launch or resume. The
    /// adapter must also refresh assignment approval and native enforcement.
    pub fn validate_session(&self, child: &TaskBinding) -> Result<(), String> {
        if !child.valid()
            || child.authority != self.authority
            || child.task_id != self.task_id
            || child.session_id == self.parent_session
            || child.assignment_tree != self.assignment_tree
            || child.role != self.role
            || child.scope != self.scope
            || child.workspace != self.workspace
            || child.ancestors != self.ancestors
            || (self.read_only && !child.native_read_only)
            || !ceiling_within(&child.ceiling, &self.ceiling)
        {
            return Err("child session does not match the authorized launch".into());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FactEvidence {
    pub binding: OperationBinding,
    pub values: BTreeMap<String, bool>,
}

#[derive(Debug, Clone, Default)]
pub struct Evidence {
    /// Current authenticated booleans for this operation.
    pub facts: Option<FactEvidence>,
    pub observed_effects: BTreeSet<Effect>,
    pub review: Option<ReviewProof>,
    pub ci: Option<CiProof>,
    pub draft: Option<DraftApproval>,
    pub retry: Option<RetryState>,
    pub delegation: Option<DelegationApproval>,
}

#[derive(Debug, Clone)]
pub struct Operation {
    /// The explicitly requested policy selector, if the invocation named one.
    pub selector: Option<Target>,
    pub binding: OperationBinding,
    pub workspace_proof: Option<WorkspaceProof>,
    pub child: Option<DelegationRequest>,
    pub evidence: Evidence,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Permit {
    pub session_id: String,
    pub task_id: String,
    pub binding: OperationBinding,
    pub effects: BTreeSet<Effect>,
    pub limit: Option<u32>,
    pub child: Option<AuthorizedChild>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
    Allow(Box<Permit>),
    Deny(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayeredPolicy {
    base: PolicyLayer,
    restrictions: Vec<PolicyLayer>,
}

impl LayeredPolicy {
    /// Compile the enrolled, approved base and its enrolled restrictions.
    pub fn new(base: PolicyLayer, restrictions: Vec<PolicyLayer>) -> Result<Self, String> {
        validate_layer_declarations(&base, &base)?;
        for layer in &restrictions {
            if !layer.extends.is_empty()
                || !layer.resources.is_empty()
                || !layer.connections.is_empty()
                || !layer.rules.is_empty()
                || layer.defaults.run.is_some()
                || layer.agents.iter().any(|(role, agent)| {
                    !base.agents.contains_key(role)
                        || !agent.rules.is_empty()
                        || agent.run.is_some()
                        || agent.owns.is_some()
                })
            {
                return Err("restrictive layers may only narrow trusted roles".into());
            }
            validate_layer_declarations(layer, &base)?;
        }
        Ok(Self { base, restrictions })
    }

    /// Stable content digest for this policy revision.
    pub fn digest(&self) -> Result<String, String> {
        let bytes = serde_json::to_vec(&(&self.base, &self.restrictions))
            .map_err(|error| error.to_string())?;
        Ok(format!("sha256:{:x}", Sha256::digest(bytes)))
    }

    /// Authorize the exact operation at its point of use. Call only from a
    /// trusted adapter with a fresh assignment and observations from their
    /// authoritative sources. Check all operations in a multi-effect invocation
    /// before performing any of them. Hold target identity stable through the
    /// effect, including filesystem containment and atomic CI consumption.
    pub fn authorize(&self, task: &TaskBinding, operation: &Operation) -> Decision {
        match self.check(task, operation) {
            Ok(permit) => Decision::Allow(Box::new(permit)),
            Err(reason) => Decision::Deny(reason),
        }
    }

    /// Apply an explicitly pinned role filter to a structured workspace
    /// operation preflighted against the enrolled workspace by the caller.
    /// Success only clears this restriction. Native permissions still apply.
    pub fn restrict_workspace(&self, role: &str, binding: &OperationBinding) -> Result<(), String> {
        if !self.base.agents.contains_key(role) {
            return Err("workspace restriction role is missing from the pinned policy".into());
        }
        let action = binding.action.as_str();
        let type_name = binding.target.type_name.as_str();
        if !matches!(
            (type_name, action),
            ("filesystem.file", "read" | "write" | "delete")
                | ("filesystem.directory", "create" | "list")
        ) {
            return Err("unsupported workspace restriction operation".into());
        }
        if !binding.target.has_workspace_path() {
            return Err("operation target is incomplete or outside the workspace".into());
        }
        if binding.digest.is_some() || binding.source.is_some() {
            return Err("workspace restrictions do not verify source or digest bindings".into());
        }
        let definition = Catalog::bundled()?.definition(type_name)?;
        let effects = minimum_effects(definition, action).collect::<BTreeSet<_>>();
        let (facts, limit) = self.effective_grants(role, None, binding, definition, None)?;
        if self.read_only(role, &[]) && (!read_action(action) || !effects.is_empty()) {
            return Err("role requires read-only workspace operations".into());
        }
        self.check_denials(role, &[], None, binding, &effects)?;
        if !facts.is_empty() || limit.is_some() {
            return Err(
                "required evidence or limits are unavailable in workspace restrictions".into(),
            );
        }
        Ok(())
    }

    fn check(&self, task: &TaskBinding, operation: &Operation) -> Result<Permit, String> {
        let catalog = Catalog::bundled()?;
        let binding = &operation.binding;
        let action = binding.action.as_str();
        let target = &binding.target;
        if !task.valid()
            || !self.base.agents.contains_key(&task.role)
            || task
                .ancestors
                .iter()
                .any(|role| !self.base.agents.contains_key(role))
        {
            return Err("trusted assignment or role ancestry is incomplete".into());
        }
        target.validate(catalog, task, action, operation.workspace_proof.as_ref())?;
        let definition = catalog.definition(&target.type_name)?;
        binding.check_revision(
            task,
            definition,
            binding.source.as_ref().map(|s| s.revision.as_str()),
        )?;
        if action == "retry"
            && task
                .selectors
                .get(TASK_BUILD)
                .is_none_or(|job| &job.resource != target)
        {
            return Err("retry requires the authenticated job and artifact binding".into());
        }
        if !task
            .ceiling
            .iter()
            .any(|entry| entry.action == action && entry.target.contains(target))
        {
            return Err("operation is outside the authenticated assignment".into());
        }

        let read_only = task.native_read_only || self.read_only(&task.role, &task.ancestors);
        if read_only && (!task.native_read_only || (!read_action(action) && action != "delegate")) {
            return Err("role requires native read-only enforcement".into());
        }
        if let Some(selector) = &operation.selector {
            if !self.matches(Some(task), selector, binding)? {
                return Err("requested selector does not match the observed operation".into());
            }
        }

        let mut effects = operation.evidence.observed_effects.clone();
        effects.extend(minimum_effects(definition, action));
        if read_only && !effects.is_empty() {
            return Err("observed effects exceed read-only authority".into());
        }
        let child_role = operation
            .child
            .as_ref()
            .map(|request| request.role.as_str());
        if (action == "delegate") != child_role.is_some() {
            return Err("delegate requires a child request".into());
        }
        let (facts, limit) =
            self.effective_grants(&task.role, Some(task), binding, definition, child_role)?;
        self.check_denials(&task.role, &task.ancestors, Some(task), binding, &effects)?;

        let child = if let Some(request) = &operation.child {
            Some(self.authorize_child(task, request, operation.evidence.delegation.as_ref())?)
        } else {
            None
        };
        for fact in facts {
            let holds = match fact {
                "reviewed" => valid_review(task, binding, &operation.evidence),
                "ci-passed" => valid_ci(binding, &operation.evidence),
                "approved-draft" => valid_draft(task, binding, &operation.evidence),
                "role-authorized" => child.is_some(),
                name => operation.evidence.facts.as_ref().is_some_and(|facts| {
                    &facts.binding == binding && facts.values.get(name) == Some(&true)
                }),
            };
            if !holds {
                return Err(format!(
                    "required operation evidence is missing or stale: {fact}"
                ));
            }
        }
        if let Some(limit) = limit {
            if action != "retry"
                || !operation.evidence.retry.as_ref().is_some_and(|retry| {
                    retry.atomic_limit_supported && &retry.binding == binding && retry.used < limit
                })
                || binding.digest.is_none()
                || !valid_source(binding)
            {
                return Err("shared operation limit is reached or cannot be enforced".into());
            }
        }
        Ok(Permit {
            session_id: task.session_id.clone(),
            task_id: task.task_id.clone(),
            binding: binding.clone(),
            effects,
            limit,
            child,
        })
    }

    fn layers(&self) -> impl Iterator<Item = &PolicyLayer> {
        std::iter::once(&self.base).chain(&self.restrictions)
    }

    fn read_only(&self, role: &str, ancestors: &[String]) -> bool {
        self.layers().any(|layer| {
            std::iter::once(role)
                .chain(ancestors.iter().map(String::as_str))
                .filter_map(|role| layer.agents.get(role))
                .any(|agent| agent.access.as_deref() == Some("read-only"))
        })
    }

    fn matches(
        &self,
        task: Option<&TaskBinding>,
        target: &Target,
        binding: &OperationBinding,
    ) -> Result<bool, String> {
        match task {
            Some(task) => matches_target(
                &self.base,
                task,
                target,
                &binding.action,
                &binding.target,
                binding.digest.as_deref(),
            ),
            None => matches_workspace_target(&self.base, target, &binding.action, &binding.target),
        }
    }

    fn effective_grants<'a>(
        &'a self,
        role: &str,
        task: Option<&TaskBinding>,
        binding: &OperationBinding,
        definition: &'a Definition,
        child_role: Option<&str>,
    ) -> Result<(BTreeSet<&'a str>, Option<u32>), String> {
        let action = &binding.action;
        let mut facts = definition
            .requires
            .get(action)
            .into_iter()
            .flatten()
            .map(String::as_str)
            .collect::<BTreeSet<_>>();
        let mut limit = definition.limit.get(action).copied();

        let base_grants = self
            .base
            .agents
            .get(role)
            .and_then(|agent| agent.can.as_deref())
            .unwrap_or_default();
        let restriction_lists = self.restrictions.iter().filter_map(|layer| {
            layer
                .agents
                .get(role)
                .and_then(|agent| agent.can.as_deref())
        });
        for grants in std::iter::once(base_grants).chain(restriction_lists) {
            let mut matched = false;
            for grant in grants {
                if self.grant_matches(task, grant, binding, child_role)? {
                    matched = true;
                    facts.extend(grant.when.iter().map(String::as_str));
                    limit = limit.into_iter().chain(grant.limit).min();
                }
            }
            if !matched {
                return Err("no effective grant for the observed target".into());
            }
        }
        // Ancestor grants do not authorize the child, but conditions and
        // shared limits on an overlapping grant still apply.
        if let Some(assignment) = task {
            for layer in self.layers() {
                for grant in assignment
                    .ancestors
                    .iter()
                    .filter_map(|role| layer.agents.get(role))
                    .filter_map(|agent| agent.can.as_deref())
                    .flatten()
                {
                    if self.grant_matches(task, grant, binding, child_role)? {
                        facts.extend(grant.when.iter().map(String::as_str));
                        limit = limit.into_iter().chain(grant.limit).min();
                    }
                }
            }
        }
        Ok((facts, limit))
    }

    fn grant_matches(
        &self,
        task: Option<&TaskBinding>,
        grant: &Grant,
        binding: &OperationBinding,
        child_role: Option<&str>,
    ) -> Result<bool, String> {
        if grant.action != binding.action || grant.role.as_deref() != child_role {
            return Ok(false);
        }
        for selector in grant.resource.iter() {
            if self.matches(task, selector, binding)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn check_denials(
        &self,
        role: &str,
        ancestors: &[String],
        task: Option<&TaskBinding>,
        binding: &OperationBinding,
        effects: &BTreeSet<Effect>,
    ) -> Result<(), String> {
        for layer in self.layers() {
            for agent in std::iter::once(role)
                .chain(ancestors.iter().map(String::as_str))
                .filter_map(|role| layer.agents.get(role))
            {
                for denial in &agent.deny {
                    let denied = match denial {
                        Deny::Action(action) => action == &binding.action,
                        Deny::Scoped(denial) => {
                            denial.action == binding.action
                                && self.matches(task, &denial.resource, binding)?
                        }
                        Deny::Effect(denial) => effects.contains(&Effect::parse(&denial.effect)),
                    };
                    if denied {
                        return Err("operation is explicitly denied".into());
                    }
                }
            }
        }
        Ok(())
    }

    fn authorize_child(
        &self,
        task: &TaskBinding,
        request: &DelegationRequest,
        approval: Option<&DelegationApproval>,
    ) -> Result<AuthorizedChild, String> {
        let approval = approval.ok_or("independent assignment approval is missing")?;
        if !approval.current_user_approval
            || approval.authority != task.authority
            || approval.task_id != task.task_id
            || approval.parent_session != task.session_id
            || approval.parent_role != task.role
            || approval.role != request.role
            || approval.scope != request.scope
            || request.scope != task.scope
            || approval.workspace != request.workspace
            || request.workspace != task.workspace
            || !request.isolated_launch_supported
            || request.role == task.role
            || task.ancestors.contains(&request.role)
            || !self.base.agents.contains_key(&request.role)
        {
            return Err("child role, task, parent or scope is not independently authorized".into());
        }
        // The root's direct grants and the first child's approved scope are
        // independent. A delegated parent already carries an inherited ceiling.
        if request.ceiling.is_empty()
            || !ceiling_within(&request.ceiling, &approval.ceiling)
            || (!task.ancestors.is_empty() && !ceiling_within(&request.ceiling, &task.ceiling))
        {
            return Err("child operation ceiling exceeds the approved assignment".into());
        }

        let mut ancestors = task.ancestors.clone();
        ancestors.push(task.role.clone());
        let read_only = task.native_read_only || self.read_only(&request.role, &ancestors);
        if read_only
            && (!request.native_read_only_supported
                || request
                    .ceiling
                    .iter()
                    .any(|access| !read_action(&access.action) && access.action != "delegate"))
        {
            return Err("child scope exceeds inherited read-only authority".into());
        }
        for access in &request.ceiling {
            let catalog = Catalog::bundled()?;
            let type_name = match &access.target {
                Scope::Exact(resource) => &resource.type_name,
                Scope::Workspace { type_name, .. } => type_name,
            };
            let definition = catalog.definition(type_name)?;
            if !definition.actions.contains(&access.action) {
                return Err("child ceiling contains an incompatible operation".into());
            }
            let minimum_effects = definition
                .effects
                .get(&access.action)
                .into_iter()
                .flatten()
                .map(|effect| Effect::parse(effect))
                .collect::<BTreeSet<_>>();
            match &access.target {
                Scope::Exact(target) => {
                    let binding = OperationBinding {
                        action: access.action.clone(),
                        target: target.clone(),
                        digest: None,
                        source: None,
                    };
                    self.check_denials(
                        &request.role,
                        &ancestors,
                        Some(task),
                        &binding,
                        &minimum_effects,
                    )?;
                }
                Scope::Workspace { .. } => {
                    // The pattern is a ceiling, with each scoped denial checked at use.
                    for layer in self.layers() {
                        for agent in std::iter::once(&request.role)
                            .chain(&ancestors)
                            .filter_map(|role| layer.agents.get(role))
                        {
                            for denial in &agent.deny {
                                let denied = match denial {
                                    Deny::Action(action) => action == &access.action,
                                    Deny::Effect(denial) => {
                                        minimum_effects.contains(&Effect::parse(&denial.effect))
                                    }
                                    Deny::Scoped(_) => false,
                                };
                                if denied {
                                    return Err(
                                        "child ceiling includes a forbidden operation".into()
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(AuthorizedChild {
            authority: task.authority.clone(),
            task_id: task.task_id.clone(),
            parent_session: task.session_id.clone(),
            assignment_tree: task.assignment_tree.clone(),
            role: request.role.clone(),
            scope: request.scope.clone(),
            workspace: request.workspace.clone(),
            ancestors,
            ceiling: request.ceiling.clone(),
            read_only,
        })
    }
}

fn ceiling_within(requested: &[Access], allowed: &[Access]) -> bool {
    requested.iter().all(|request| {
        allowed.iter().any(|entry| {
            entry.action == request.action && entry.target.contains_scope(&request.target)
        })
    })
}

fn read_action(action: &str) -> bool {
    matches!(
        action,
        "read" | "list" | "query" | "compare" | "verify" | "logs"
    )
}

fn minimum_effects<'a>(
    definition: &'a Definition,
    action: &str,
) -> impl Iterator<Item = Effect> + 'a {
    definition
        .effects
        .get(action)
        .into_iter()
        .flatten()
        .map(|effect| Effect::parse(effect))
}

fn valid_source(binding: &OperationBinding) -> bool {
    binding.source.as_ref().is_some_and(|source| {
        !source.revision.trim().is_empty()
            && !source.base.trim().is_empty()
            && !source.base_revision.trim().is_empty()
            && !source.repository.host.trim().is_empty()
            && !source.repository.scope.trim().is_empty()
            && !source.repository.canonical_id.trim().is_empty()
            && valid_actor(&source.author)
            && match &binding.target.identity {
                Identity::Object {
                    connection,
                    base: Some(base),
                    ..
                } => &source.base == base && &source.repository == connection,
                _ => true,
            }
    })
}

fn valid_actor(actor: &Actor) -> bool {
    !actor.principal.trim().is_empty() && !actor.assignment_tree.trim().is_empty()
}

fn acting_as(task: &TaskBinding, actor: &Actor) -> bool {
    actor.principal == task.principal && actor.assignment_tree == task.assignment_tree
}

fn independent(reviewer: &Actor, actor: &Actor) -> bool {
    valid_actor(reviewer)
        && reviewer.principal != actor.principal
        && reviewer.assignment_tree != actor.assignment_tree
}

fn valid_review(task: &TaskBinding, binding: &OperationBinding, evidence: &Evidence) -> bool {
    valid_source(binding)
        && evidence.review.as_ref().is_some_and(|proof| {
            &proof.binding == binding
                && proof.current_independent_approval
                && acting_as(task, &proof.publisher)
                && independent(&proof.reviewer, &proof.publisher)
                && binding
                    .source
                    .as_ref()
                    .is_some_and(|source| independent(&proof.reviewer, &source.author))
        })
}

fn valid_ci(binding: &OperationBinding, evidence: &Evidence) -> bool {
    valid_source(binding)
        && (binding.digest.is_some() || binding.action == "merge")
        && evidence.ci.as_ref().is_some_and(|proof| {
            &proof.binding == binding
                && proof.current_protected_policy
                && !proof.required.is_empty()
                && proof.required.iter().all(|(workflow, definition)| {
                    !workflow.trim().is_empty()
                        && !definition.trim().is_empty()
                        && proof.successful.get(workflow) == Some(definition)
                        && !proof.skipped.contains(workflow)
                })
        })
}

fn valid_draft(task: &TaskBinding, binding: &OperationBinding, evidence: &Evidence) -> bool {
    binding.digest.is_some()
        && evidence.draft.as_ref().is_some_and(|proof| {
            &proof.binding == binding
                && proof.current
                && acting_as(task, &proof.publisher)
                && independent(&proof.approver, &proof.publisher)
        })
}
