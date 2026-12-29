//! Enforcement over authenticated assignments and point-of-use adapter observations.
use crate::engine::{resolve, unmet_conditions, Effect as Disposition, Finding, Unmet};
use resources::{
    matches_target, matches_workspace_target, validate_layer_declarations, Catalog, Definition,
};
pub use resources::{
    Access, Branch, Effect, Identity, Resource, Scope, TaskBinding, TaskTarget, TrustedConnection,
    WorkspaceProof,
};
use schema::{DefaultEffect, Deny, Grant, TASK_BUILD, TASK_PULL_REQUEST};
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

struct AccessEvaluation<'a> {
    grant: Finding,
    facts: BTreeMap<&'a str, String>,
    limit: Option<(u32, String)>,
}

impl LayeredPolicy {
    /// Compile the enrolled, approved base and its enrolled restrictions.
    pub fn new(base: PolicyLayer, restrictions: Vec<PolicyLayer>) -> Result<Self, String> {
        validate_layer_declarations(&base, &base)?;
        validate_defaults(&base)?;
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
                        || agent
                            .defaults
                            .iter()
                            .any(|rule| rule.effect == DefaultEffect::Allow)
                })
            {
                return Err("restrictive layers may only narrow trusted roles".into());
            }
            validate_layer_declarations(layer, &base)?;
            validate_defaults(layer)?;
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
        match self.authorize_with_finding(task, operation) {
            Ok((permit, _)) => Decision::Allow(Box::new(permit)),
            Err(finding) => Decision::Deny(finding.reason),
        }
    }

    /// Apply an explicitly pinned role filter to a structured workspace
    /// operation preflighted against the enrolled workspace by the caller.
    /// Success only clears this restriction. Native permissions still apply.
    pub fn restrict_workspace(&self, role: &str, binding: &OperationBinding) -> Result<(), String> {
        self.restrict_workspace_with_finding(role, binding)
            .map(|_| ())
            .map_err(|finding| finding.reason)
    }

    /// Like [Self::restrict_workspace], with the decisive finding on either
    /// path. An Ask is a refusal and retains its original effect.
    pub fn restrict_workspace_with_finding(
        &self,
        role: &str,
        binding: &OperationBinding,
    ) -> Result<Finding, Finding> {
        if !self.base.agents.contains_key(role) {
            return Err(refusal(
                "workspace.preflight",
                "workspace restriction role is missing from the pinned policy",
            ));
        }
        let action = binding.action.as_str();
        let type_name = binding.target.type_name.as_str();
        if !matches!(
            (type_name, action),
            ("filesystem.file", "read" | "write" | "delete")
                | ("filesystem.directory", "create" | "list")
        ) {
            return Err(refusal(
                "workspace.preflight",
                "unsupported workspace restriction operation",
            ));
        }
        if !binding.target.has_workspace_path() {
            return Err(refusal(
                "workspace.preflight",
                "operation target is incomplete or outside the workspace",
            ));
        }
        if binding.digest.is_some() || binding.source.is_some() {
            return Err(refusal(
                "workspace.preflight",
                "workspace restrictions do not verify source or digest bindings",
            ));
        }
        let definition = Catalog::bundled()
            .and_then(|catalog| catalog.definition(type_name))
            .map_err(|reason| refusal("catalog", reason))?;
        let effects = minimum_effects(definition, action).collect::<BTreeSet<_>>();
        if let Some(source) = self.read_only_source(role, &[]) {
            if !read_action(action) || !effects.is_empty() {
                return Err(refusal(
                    source,
                    "role requires read-only workspace operations",
                ));
            }
        }
        let AccessEvaluation {
            grant,
            facts,
            limit,
        } = self.evaluate_access(role, None, binding, definition, None, &effects)?;
        let mut findings = vec![grant];
        if let Some(source) = facts
            .into_values()
            .next()
            .or_else(|| limit.map(|(_, source)| source))
        {
            findings.push(Finding {
                source,
                effect: Disposition::Ask,
                reason: "required evidence or limits are unavailable in workspace restrictions"
                    .into(),
            });
        }
        let decision = resolve(Disposition::Deny, &findings);
        if decision.effect == Disposition::Allow {
            Ok(decision)
        } else {
            Err(decision)
        }
    }

    /// Like [Self::authorize], with the decisive finding accompanying a
    /// permit or refusal. An Ask is a refusal and retains its original effect.
    pub fn authorize_with_finding(
        &self,
        task: &TaskBinding,
        operation: &Operation,
    ) -> Result<(Permit, Finding), Finding> {
        let catalog = Catalog::bundled().map_err(|reason| refusal("catalog", reason))?;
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
            return Err(refusal(
                "operation.binding",
                "trusted assignment or role ancestry is incomplete",
            ));
        }
        target
            .validate(catalog, task, action, operation.workspace_proof.as_ref())
            .map_err(|reason| refusal("operation.binding", reason))?;
        let definition = catalog
            .definition(&target.type_name)
            .map_err(|reason| refusal("operation.binding", reason))?;
        binding
            .check_revision(
                task,
                definition,
                binding.source.as_ref().map(|s| s.revision.as_str()),
            )
            .map_err(|reason| refusal("operation.binding", reason))?;
        if action == "retry"
            && task
                .selectors
                .get(TASK_BUILD)
                .is_none_or(|job| &job.resource != target)
        {
            return Err(refusal(
                "operation.binding",
                "retry requires the authenticated job and artifact binding",
            ));
        }
        if !task
            .ceiling
            .iter()
            .any(|entry| entry.action == action && entry.target.contains(target))
        {
            return Err(refusal(
                "operation.binding",
                "operation is outside the authenticated assignment",
            ));
        }

        let read_only_source = self.assignment_read_only_source(task, &task.role, &task.ancestors);
        if let Some(source) = &read_only_source {
            if !task.native_read_only || (!read_action(action) && action != "delegate") {
                return Err(refusal(
                    source.as_str(),
                    "role requires native read-only enforcement",
                ));
            }
        }
        if let Some(selector) = &operation.selector {
            if !self
                .matches(Some(task), selector, binding)
                .map_err(|reason| refusal("operation.selector", reason))?
            {
                return Err(refusal(
                    "operation.selector",
                    "requested selector does not match the observed operation",
                ));
            }
        }

        let mut effects = operation.evidence.observed_effects.clone();
        effects.extend(minimum_effects(definition, action));
        if effects
            .iter()
            .any(|effect| matches!(effect, Effect::Other(_)))
        {
            return Err(refusal(
                "operation.binding",
                "operation has an unknown effect",
            ));
        }
        if let Some(source) = read_only_source {
            if !effects.is_empty() {
                return Err(refusal(
                    source,
                    "observed effects exceed read-only authority",
                ));
            }
        }
        let child_role = operation
            .child
            .as_ref()
            .map(|request| request.role.as_str());
        if (action == "delegate") != child_role.is_some() {
            return Err(refusal(
                "operation.binding",
                "delegate requires a child request",
            ));
        }
        let AccessEvaluation {
            grant,
            facts,
            limit,
        } = self.evaluate_access(
            &task.role,
            Some(task),
            binding,
            definition,
            child_role,
            &effects,
        )?;

        let child = if let Some(request) = &operation.child {
            Some(self.authorize_child(task, request, operation.evidence.delegation.as_ref())?)
        } else {
            None
        };
        let unmet = unmet_conditions(facts.keys().copied(), |fact| match fact {
            // A failed proof check can also mean absent or stale evidence.
            // Only a bound Boolean fact can attest a negative here.
            "reviewed" => valid_review(task, binding, &operation.evidence).then_some(true),
            "ci-passed" => valid_ci(binding, &operation.evidence).then_some(true),
            "approved-draft" => valid_draft(task, binding, &operation.evidence).then_some(true),
            "role-authorized" => child.is_some().then_some(true),
            name => operation
                .evidence
                .facts
                .as_ref()
                .filter(|facts| &facts.binding == binding)
                .and_then(|facts| facts.values.get(name).copied()),
        });
        let mut findings = vec![grant];
        for (fact, state) in unmet {
            let (effect, reason) = match state {
                Unmet::False => (Disposition::Deny, "required operation condition is false"),
                Unmet::Unknown => (
                    Disposition::Ask,
                    "required operation evidence is missing or stale",
                ),
            };
            findings.push(Finding {
                source: facts[fact].clone(),
                effect,
                reason: format!("{reason}: {fact}"),
            });
        }
        let limit = limit.map(|(limit, source)| {
            if action != "retry"
                || !operation.evidence.retry.as_ref().is_some_and(|retry| {
                    retry.atomic_limit_supported && &retry.binding == binding && retry.used < limit
                })
                || binding.digest.is_none()
                || !valid_source(binding)
            {
                findings.push(Finding {
                    source,
                    effect: Disposition::Deny,
                    reason: "shared operation limit is reached or cannot be enforced".into(),
                });
            }
            limit
        });
        let decision = resolve(Disposition::Deny, &findings);
        if decision.effect != Disposition::Allow {
            return Err(decision);
        }
        Ok((
            Permit {
                session_id: task.session_id.clone(),
                task_id: task.task_id.clone(),
                binding: binding.clone(),
                effects,
                limit,
                child,
            },
            decision,
        ))
    }

    fn layers(&self) -> impl Iterator<Item = &PolicyLayer> {
        std::iter::once(&self.base).chain(&self.restrictions)
    }

    fn read_only_source(&self, role: &str, ancestors: &[String]) -> Option<String> {
        self.layers().enumerate().find_map(|(index, layer)| {
            std::iter::once(role)
                .chain(ancestors.iter().map(String::as_str))
                .find(|role| {
                    layer
                        .agents
                        .get(*role)
                        .and_then(|agent| agent.access.as_deref())
                        == Some("read-only")
                })
                .map(|role| format!("layer[{index}].agents.{role}.access"))
        })
    }

    fn assignment_read_only_source(
        &self,
        task: &TaskBinding,
        role: &str,
        ancestors: &[String],
    ) -> Option<String> {
        self.read_only_source(role, ancestors).or_else(|| {
            task.native_read_only
                .then(|| "assignment.native_read_only".into())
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

    fn evaluate_access<'a>(
        &'a self,
        role: &str,
        task: Option<&TaskBinding>,
        binding: &OperationBinding,
        definition: &'a Definition,
        child_role: Option<&str>,
        effects: &BTreeSet<Effect>,
    ) -> Result<AccessEvaluation<'a>, Finding> {
        let action = &binding.action;
        let mut facts = definition
            .requires
            .get(action)
            .into_iter()
            .flatten()
            .map(|fact| (fact.as_str(), "catalog.requires".into()))
            .collect::<BTreeMap<&str, String>>();
        let mut limit = definition
            .limit
            .get(action)
            .map(|&limit| (limit, "catalog.limit".into()));
        // Keep the first source for duplicate facts and equal limits.
        let mut record_constraints = |grant: &'a Grant, source: &str| {
            for fact in &grant.when {
                facts.entry(fact.as_str()).or_insert_with(|| source.into());
            }
            if let Some(value) = grant.limit {
                if limit.as_ref().is_none_or(|(prior, _)| value < *prior) {
                    limit = Some((value, source.into()));
                }
            }
        };

        let mut findings = Vec::new();
        for (index, layer) in self.layers().enumerate() {
            let Some(agent) = layer.agents.get(role) else {
                continue;
            };
            if index != 0 && agent.can.is_none() {
                continue;
            }
            let mut matched = false;
            let source = format!("layer[{index}].agents.{role}.can");
            for grant in agent.can.iter().flatten() {
                if self
                    .grant_matches(task, grant, binding, child_role)
                    .map_err(|reason| refusal(source.as_str(), reason))?
                {
                    matched = true;
                    record_constraints(grant, &source);
                }
            }
            let fallback = !matched
                && index == 0
                && task.is_some_and(|task| {
                    child_role.is_none()
                        && agent.defaults.iter().any(|rule| {
                            rule.effect == DefaultEffect::Allow
                                && rule.resource == binding.target.type_name
                                && rule.action == *action
                        })
                        // A default cannot bypass selectors, conditions or
                        // digest pins on explicit grants for this category.
                        && !agent.can.iter().flatten().any(|grant| {
                            grant.action == *action
                                && grant.resource.iter().any(|target| match target {
                                    Target::Named(name) => {
                                        self.base.resources[name].type_name == binding.target.type_name
                                    }
                                    Target::Task(name) => definition.task.as_ref() == Some(name),
                                })
                        })
                        // The operation ceiling carries resource identity,
                        // but it does not carry the approved artifact bytes.
                        && (definition.selector != resources::Selector::Artifact
                            || task.selectors.values().any(|bound| {
                                bound.resource == binding.target && bound.digest.is_some()
                            }))
                });
            let (field, effect, reason) = match (matched, fallback) {
                (true, _) => (
                    "can",
                    Disposition::Allow,
                    "grant matches the observed target",
                ),
                (_, true) => (
                    "defaults",
                    Disposition::Allow,
                    "category default applies to the authenticated assignment",
                ),
                _ if index == 0 && category_denied(agent, &binding.target.type_name, action) => (
                    "defaults",
                    Disposition::Deny,
                    "no effective grant for the observed target",
                ),
                _ => (
                    "can",
                    Disposition::Deny,
                    "no effective grant for the observed target",
                ),
            };
            findings.push(Finding {
                source: format!("layer[{index}].agents.{role}.{field}"),
                effect,
                reason: reason.into(),
            });
        }
        let ancestors = task.map_or(&[][..], |task| task.ancestors.as_slice());
        findings.extend(self.denial_finding(role, ancestors, task, binding, effects)?);
        let decision = resolve(Disposition::Deny, &findings);
        if decision.effect != Disposition::Allow {
            return Err(decision);
        }
        // Ancestor grants do not authorize the child, but conditions and
        // shared limits on an overlapping grant still apply.
        if let Some(assignment) = task {
            for (index, layer) in self.layers().enumerate() {
                for role in &assignment.ancestors {
                    let source = format!("layer[{index}].agents.{role}.can");
                    let Some(grants) = layer.agents.get(role).and_then(|agent| agent.can.as_ref())
                    else {
                        continue;
                    };
                    for grant in grants {
                        if self
                            .grant_matches(task, grant, binding, child_role)
                            .map_err(|reason| refusal(source.as_str(), reason))?
                        {
                            record_constraints(grant, &source);
                        }
                    }
                }
            }
        }
        Ok(AccessEvaluation {
            grant: decision,
            facts,
            limit,
        })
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
    ) -> Result<(), Finding> {
        match self.denial_finding(role, ancestors, task, binding, effects)? {
            Some(finding) => Err(finding),
            None => Ok(()),
        }
    }

    fn denial_finding(
        &self,
        role: &str,
        ancestors: &[String],
        task: Option<&TaskBinding>,
        binding: &OperationBinding,
        effects: &BTreeSet<Effect>,
    ) -> Result<Option<Finding>, Finding> {
        for (index, layer) in self.layers().enumerate() {
            for role in std::iter::once(role).chain(ancestors.iter().map(String::as_str)) {
                let Some(agent) = layer.agents.get(role) else {
                    continue;
                };
                if index != 0 && category_denied(agent, &binding.target.type_name, &binding.action)
                {
                    return Ok(Some(Finding {
                        source: format!("layer[{index}].agents.{role}.defaults"),
                        effect: Disposition::Deny,
                        reason: "operation category is denied by a restrictive layer".into(),
                    }));
                }
                let source = format!("layer[{index}].agents.{role}.deny");
                for denial in &agent.deny {
                    let denied = match denial {
                        Deny::Action(action) => action == &binding.action,
                        Deny::Scoped(denial) => {
                            denial.action == binding.action
                                && self
                                    .matches(task, &denial.resource, binding)
                                    .map_err(|reason| refusal(source.as_str(), reason))?
                        }
                        Deny::Effect(denial) => effects.contains(&Effect::parse(&denial.effect)),
                    };
                    if denied {
                        return Ok(Some(refusal(source, "operation is explicitly denied")));
                    }
                }
            }
        }
        Ok(None)
    }

    fn authorize_child(
        &self,
        task: &TaskBinding,
        request: &DelegationRequest,
        approval: Option<&DelegationApproval>,
    ) -> Result<AuthorizedChild, Finding> {
        let approval = approval.ok_or_else(|| {
            refusal(
                "delegation.approval",
                "independent assignment approval is missing",
            )
        })?;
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
            return Err(refusal(
                "delegation.approval",
                "child role, task, parent or scope is not independently authorized",
            ));
        }
        // The root's direct grants and the first child's approved scope are
        // independent. A delegated parent already carries an inherited ceiling.
        if request.ceiling.is_empty()
            || !ceiling_within(&request.ceiling, &approval.ceiling)
            || (!task.ancestors.is_empty() && !ceiling_within(&request.ceiling, &task.ceiling))
        {
            return Err(refusal(
                "delegation.approval",
                "child operation ceiling exceeds the approved assignment",
            ));
        }

        let mut ancestors = task.ancestors.clone();
        ancestors.push(task.role.clone());
        let read_only_source = self.assignment_read_only_source(task, &request.role, &ancestors);
        if let Some(source) = &read_only_source {
            if !request.native_read_only_supported
                || request
                    .ceiling
                    .iter()
                    .any(|access| !read_action(&access.action) && access.action != "delegate")
            {
                return Err(refusal(
                    source.as_str(),
                    "child scope exceeds inherited read-only authority",
                ));
            }
        }
        for access in &request.ceiling {
            let catalog = Catalog::bundled().map_err(|reason| refusal("catalog", reason))?;
            let type_name = match &access.target {
                Scope::Exact(resource) => &resource.type_name,
                Scope::Workspace { type_name, .. } => type_name,
            };
            let definition = catalog
                .definition(type_name)
                .map_err(|reason| refusal("delegation.ceiling", reason))?;
            if !definition.actions.contains(&access.action) {
                return Err(refusal(
                    "delegation.ceiling",
                    "child ceiling contains an incompatible operation",
                ));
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
                    for (index, layer) in self.layers().enumerate() {
                        for role in std::iter::once(&request.role).chain(&ancestors) {
                            let Some(agent) = layer.agents.get(role) else {
                                continue;
                            };
                            if index != 0 && category_denied(agent, type_name, &access.action) {
                                return Err(refusal(
                                    format!("layer[{index}].agents.{role}.defaults"),
                                    "child ceiling includes a forbidden operation",
                                ));
                            }
                            for denial in &agent.deny {
                                let denied = match denial {
                                    Deny::Action(action) => action == &access.action,
                                    Deny::Effect(denial) => {
                                        minimum_effects.contains(&Effect::parse(&denial.effect))
                                    }
                                    Deny::Scoped(_) => false,
                                };
                                if denied {
                                    return Err(refusal(
                                        format!("layer[{index}].agents.{role}.deny"),
                                        "child ceiling includes a forbidden operation",
                                    ));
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
            read_only: read_only_source.is_some(),
        })
    }
}

fn refusal(source: impl Into<String>, reason: impl Into<String>) -> Finding {
    let reason = reason.into();
    // Resource lookup errors include the submitted type, which need not be
    // a catalog identifier.
    let reason = if reason.starts_with("unknown resource type ") {
        "unknown resource type".into()
    } else {
        reason
    };
    Finding {
        source: source.into(),
        effect: Disposition::Deny,
        reason,
    }
}

fn validate_defaults(layer: &PolicyLayer) -> Result<(), String> {
    let catalog = Catalog::bundled()?;
    for (role, agent) in &layer.agents {
        for rule in &agent.defaults {
            if !catalog
                .definition(&rule.resource)?
                .actions
                .contains(&rule.action)
            {
                return Err(format!(
                    "agents.{role}.defaults: incompatible resource and action"
                ));
            }
        }
    }
    Ok(())
}

fn category_denied(agent: &schema::Agent, type_name: &str, action: &str) -> bool {
    agent.defaults.iter().any(|rule| {
        rule.effect == DefaultEffect::Deny && rule.resource == type_name && rule.action == action
    })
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
