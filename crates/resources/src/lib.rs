//! Catalog validation and resolution against authenticated operation targets.
pub mod protected;
pub mod workspace;

use schema::{
    Deny, PolicyLayer, ResourceDecl, Target, TASK_ASSIGNMENT, TASK_BRANCH, TASK_PULL_REQUEST,
};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

const BUNDLED_CATALOG: &str = include_str!("../catalog.json");

#[derive(Debug, Deserialize)]
pub struct Catalog {
    #[serde(flatten)]
    pub entries: BTreeMap<String, Definition>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Definition {
    pub selector: Selector,
    pub actions: BTreeSet<String>,
    #[serde(default)]
    pub task: Option<String>,
    #[serde(default)]
    pub requires: BTreeMap<String, BTreeSet<String>>,
    #[serde(default, rename = "when")]
    pub conditional: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    pub effects: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    pub limit: BTreeMap<String, u32>,
    #[serde(default, rename = "observationUnit")]
    pub observation_unit: Option<String>,
    #[serde(default, rename = "advisoryFacts")]
    pub advisory_facts: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Selector {
    Workspace,
    Connection,
    Change,
    Artifact,
}

impl Catalog {
    pub fn bundled() -> Result<&'static Self, String> {
        static CATALOG: OnceLock<Result<Catalog, String>> = OnceLock::new();
        CATALOG
            .get_or_init(|| {
                serde_json::from_str(BUNDLED_CATALOG)
                    .map_err(|error| format!("bundled catalog: {error}"))
            })
            .as_ref()
            .map_err(Clone::clone)
    }

    pub fn definition(&self, type_name: &str) -> Result<&Definition, String> {
        self.entries
            .get(type_name)
            .ok_or_else(|| format!("unknown resource type {type_name}"))
    }
}

/// Authenticated service and parent/container identity. Aliases for the same
/// enrolled connection must report the same canonical ID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedConnection {
    pub host: String,
    pub scope: String,
    pub canonical_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resource {
    pub type_name: String,
    pub identity: Identity,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Identity {
    Object {
        connection: TrustedConnection,
        id: String,
        /// The intended full base ref for an existing change.
        base: Option<String>,
    },
    Proposal {
        connection: TrustedConnection,
        base: String,
        /// The assigned source repository and full branch ref.
        head: Branch,
    },
    Workspace {
        root: PathBuf,
        path: PathBuf,
    },
    Assignment {
        authority: String,
        id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Branch {
    pub connection: TrustedConnection,
    pub full_ref: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskTarget {
    pub resource: Resource,
    pub revision: Option<String>,
    pub digest: Option<String>,
}

/// Runtime-only assignment. Adapters supply a current authenticated binding
/// for the running session, including its complete inherited ancestry and
/// effective operation ceiling, on every call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskBinding {
    pub authority: String,
    pub task_id: String,
    pub session_id: String,
    pub assignment_tree: String,
    pub principal: String,
    pub role: String,
    pub scope: String,
    pub workspace: PathBuf,
    pub connections: BTreeMap<String, TrustedConnection>,
    pub selectors: BTreeMap<String, TaskTarget>,
    pub ancestors: Vec<String>,
    pub ceiling: Vec<Access>,
    pub native_read_only: bool,
}

impl TaskBinding {
    pub fn assignment(&self) -> Resource {
        Resource {
            type_name: "agent.assignment".into(),
            identity: Identity::Assignment {
                authority: self.authority.clone(),
                id: self.task_id.clone(),
            },
        }
    }

    pub fn valid(&self) -> bool {
        [
            &self.authority,
            &self.task_id,
            &self.session_id,
            &self.assignment_tree,
            &self.principal,
            &self.role,
            &self.scope,
        ]
        .into_iter()
        .all(|value| present(value))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Access {
    pub action: String,
    pub target: Scope,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    Exact(Resource),
    Workspace {
        type_name: String,
        root: PathBuf,
        pattern: String,
    },
}

impl Scope {
    pub fn contains(&self, resource: &Resource) -> bool {
        match (self, &resource.identity) {
            (Self::Exact(exact), _) => exact == resource,
            (
                Self::Workspace {
                    type_name,
                    root,
                    pattern,
                },
                Identity::Workspace {
                    root: observed_root,
                    path,
                },
            ) => {
                type_name == &resource.type_name
                    && root == observed_root
                    && workspace_matches(root, path, pattern)
            }
            _ => false,
        }
    }

    pub fn contains_scope(&self, requested: &Self) -> bool {
        match requested {
            Self::Exact(resource) => self.contains(resource),
            Self::Workspace { .. } => self == requested,
        }
    }
}

/// A trusted adapter must retain a containment guarantee through the actual
/// effect. This record is only valid for that guarded operation. Resolve the
/// actual working directory first and reject aliases, multiply linked files,
/// protected metadata, and retargetable paths before setting verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceProof {
    pub absolute_request: PathBuf,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Effect {
    Deletes,
    Deploys,
    Publishes,
    RevealsSecrets,
    Other(String),
}

impl Effect {
    pub fn parse(value: &str) -> Self {
        match value {
            "deletes" => Self::Deletes,
            "deploys" => Self::Deploys,
            "publishes" => Self::Publishes,
            "reveals-secrets" => Self::RevealsSecrets,
            other => Self::Other(other.to_owned()),
        }
    }
}

impl Resource {
    /// Check the lexical shape of a workspace target. The caller must preflight
    /// the filesystem separately.
    pub fn has_workspace_path(&self) -> bool {
        matches!(&self.identity, Identity::Workspace { root, path } if workspace_matches(root, path, "**"))
    }

    pub fn validate(
        &self,
        catalog: &Catalog,
        task: &TaskBinding,
        action: &str,
        path_proof: Option<&WorkspaceProof>,
    ) -> Result<&Self, String> {
        let definition = catalog.definition(&self.type_name)?;
        if !definition.actions.contains(action) {
            return Err("action is incompatible with observed resource type".into());
        }
        let valid = match (&self.identity, definition.selector) {
            (Identity::Workspace { root, path }, Selector::Workspace) => {
                root == &task.workspace
                    && path_proof.is_some_and(|proof| {
                        proof.verified && proof.absolute_request.as_os_str() == path.as_os_str()
                    })
                    && self.has_workspace_path()
            }
            (
                Identity::Object {
                    connection,
                    id,
                    base,
                },
                selector,
            ) => {
                valid_connection(connection)
                    && present(id)
                    && match selector {
                        Selector::Change => {
                            action != "open" && base.as_deref().is_some_and(valid_ref)
                        }
                        Selector::Artifact | Selector::Connection => base.is_none(),
                        Selector::Workspace => false,
                    }
                    && (self.type_name != "git.branch" || valid_ref(id))
                    && action != "delegate"
            }
            (
                Identity::Proposal {
                    connection,
                    base,
                    head,
                },
                Selector::Change,
            ) => {
                action == "open"
                    && valid_connection(connection)
                    && valid_ref(base)
                    && valid_connection(&head.connection)
                    && valid_ref(&head.full_ref)
            }
            (Identity::Assignment { .. }, Selector::Connection) => self == &task.assignment(),
            _ => false,
        };
        if !valid {
            return Err("operation target is incomplete or outside the trusted binding".into());
        }
        Ok(self)
    }
}

/// Match one declaration against an already observed canonical target. A
/// different target is a nonmatch. An unavailable relevant binding is an error
/// so a scoped prohibition cannot silently disappear.
pub fn matches_target(
    layer: &PolicyLayer,
    task: &TaskBinding,
    target: &Target,
    action: &str,
    observed: &Resource,
    digest: Option<&str>,
) -> Result<bool, String> {
    matches_target_in_scope(layer, Some(task), target, action, observed, digest)
}

/// Match a declaration against a preflighted workspace target without task
/// identity. Task selectors for other resource types are nonmatches.
pub fn matches_workspace_target(
    layer: &PolicyLayer,
    target: &Target,
    action: &str,
    observed: &Resource,
) -> Result<bool, String> {
    if !matches!(observed.identity, Identity::Workspace { .. }) {
        return Err("expected a workspace target".into());
    }
    matches_target_in_scope(layer, None, target, action, observed, None)
}

fn matches_target_in_scope(
    layer: &PolicyLayer,
    task: Option<&TaskBinding>,
    target: &Target,
    action: &str,
    observed: &Resource,
    digest: Option<&str>,
) -> Result<bool, String> {
    match target {
        Target::Task(selector) => {
            if selector == TASK_ASSIGNMENT {
                return Ok(task.is_some_and(|task| observed == &task.assignment()));
            }
            let catalog = Catalog::bundled()?;
            if catalog.definition(&observed.type_name)?.task.as_deref() != Some(selector.as_str()) {
                return Ok(false);
            }
            let bound = task
                .ok_or("task selector is unavailable in workspace restrictions")?
                .selectors
                .get(selector)
                .ok_or("task selector is not bound")?;
            let definition = catalog.definition(&bound.resource.type_name)?;
            if definition.task.as_deref() != Some(selector.as_str()) {
                return Err("task selector has an incompatible observed type".into());
            }
            Ok(&bound.resource == observed)
        }
        Target::Named(name) => {
            let declaration = layer
                .resources
                .get(name)
                .ok_or("resource is not declared")?;
            if declaration.type_name != observed.type_name {
                return Ok(false);
            }
            match &observed.identity {
                Identity::Workspace { root, path } => Ok(declaration
                    .path
                    .as_deref()
                    .is_some_and(|pattern| workspace_matches(root, path, pattern))),
                Identity::Object { connection, id, .. } => {
                    if declaration.id.as_ref() != Some(id) {
                        return Ok(false);
                    }
                    let task = task.ok_or("connection requires an authenticated assignment")?;
                    Ok(connection_matches(layer, task, declaration, connection)?
                        && declaration
                            .digest
                            .as_deref()
                            .is_none_or(|value| digest == Some(value)))
                }
                Identity::Proposal {
                    connection,
                    base,
                    head,
                } => {
                    if action != "open" || declaration.base.as_ref() != Some(base) {
                        return Ok(false);
                    }
                    let task = task.ok_or("task branch requires an authenticated assignment")?;
                    let branch = task
                        .selectors
                        .get(TASK_BRANCH)
                        .ok_or("task branch is not bound")?;
                    Ok(branch.resource.type_name == "git.branch"
                        && branch.resource.identity
                            == (Identity::Object {
                                connection: head.connection.clone(),
                                id: head.full_ref.clone(),
                                base: None,
                            })
                        && connection_matches(layer, task, declaration, connection)?)
                }
                Identity::Assignment { .. } => Ok(false),
            }
        }
    }
}

fn connection_matches(
    layer: &PolicyLayer,
    task: &TaskBinding,
    declaration: &ResourceDecl,
    observed: &TrustedConnection,
) -> Result<bool, String> {
    let alias = declaration
        .connection
        .as_ref()
        .ok_or("resource has no connection")?;
    let pin = layer
        .connections
        .get(alias)
        .ok_or("connection pin missing")?;
    if pin.expect.host != observed.host || pin.expect.scope != observed.scope {
        return Ok(false);
    }
    let trusted = task
        .connections
        .get(alias)
        .ok_or("connection unavailable in this assignment")?;
    if trusted.host != pin.expect.host
        || trusted.scope != pin.expect.scope
        || !valid_connection(trusted)
    {
        return Err("connection does not match the enrolled pin".into());
    }
    Ok(trusted == observed)
}

/// Validate the base or validate a restriction in the context of its trusted
/// base. Only the base may define the resources referenced by either layer.
pub fn validate_layer_declarations(layer: &PolicyLayer, base: &PolicyLayer) -> Result<(), String> {
    let catalog = Catalog::bundled()?;
    layer.validate_shape()?;
    for (name, declaration) in &layer.resources {
        let definition = catalog.definition(&declaration.type_name)?;
        let connected = declaration
            .connection
            .as_ref()
            .is_some_and(|alias| base.connections.contains_key(alias));
        let id = declaration.id.as_deref().is_some_and(present);
        let no_path = declaration.root.is_none() && declaration.path.is_none();
        let no_change = declaration.base.is_none() && declaration.head.is_none();
        let valid = match definition.selector {
            Selector::Workspace => {
                declaration.root.as_deref() == Some("$task.workspace")
                    && declaration.path.as_deref().is_some_and(valid_pattern)
                    && declaration.connection.is_none()
                    && declaration.id.is_none()
                    && no_change
                    && declaration.digest.is_none()
            }
            Selector::Connection => {
                connected && id && no_path && no_change && declaration.digest.is_none()
            }
            Selector::Change => {
                connected
                    && no_path
                    && declaration.digest.is_none()
                    && ((id && no_change)
                        || (declaration.id.is_none()
                            && declaration.base.as_deref().is_some_and(valid_ref)
                            && declaration.head.as_deref() == Some(TASK_BRANCH)))
            }
            Selector::Artifact => {
                connected
                    && id
                    && no_path
                    && no_change
                    && declaration
                        .digest
                        .as_deref()
                        .is_some_and(schema::valid_digest)
            }
        };
        if !valid {
            return Err(format!(
                "resources.{name}: invalid fields for catalog selector or missing connection pin"
            ));
        }
    }
    for (role, agent) in &layer.agents {
        for grant in agent.can.iter().flatten() {
            if grant
                .role
                .as_ref()
                .is_some_and(|worker| !base.agents.contains_key(worker))
            {
                return Err(format!(
                    "agents.{role}.can: worker is absent from trusted base"
                ));
            }
            if !catalog
                .entries
                .values()
                .any(|definition| definition.actions.contains(&grant.action))
            {
                return Err(format!(
                    "agents.{role}.can: unknown action {}",
                    grant.action
                ));
            }
            let mut common_types = None::<BTreeSet<&str>>;
            for target in grant.resource.iter() {
                let definitions = compatible(&base.resources, catalog, target, &grant.action)?;
                let types = definitions
                    .iter()
                    .map(|(name, _)| *name)
                    .collect::<BTreeSet<_>>();
                common_types = Some(match common_types {
                    Some(existing) => existing.intersection(&types).copied().collect(),
                    None => types,
                });
                for (_, definition) in definitions {
                    if grant.when.iter().any(|fact| {
                        !definition
                            .conditional
                            .get(&grant.action)
                            .is_some_and(|facts| facts.contains(fact))
                    }) || grant.limit.is_some_and(|limit| {
                        definition
                            .limit
                            .get(&grant.action)
                            .is_none_or(|cap| limit > *cap)
                    }) {
                        return Err(format!("agents.{role}.can: unsupported condition or limit"));
                    }
                }
            }
            if common_types.is_some_and(|types| types.is_empty()) {
                return Err(format!(
                    "agents.{role}.can: resource alternatives have different types"
                ));
            }
        }
        for denial in &agent.deny {
            match denial {
                Deny::Scoped(scoped) => {
                    compatible(&base.resources, catalog, &scoped.resource, &scoped.action)?;
                }
                Deny::Action(action)
                    if !catalog
                        .entries
                        .values()
                        .any(|definition| definition.actions.contains(action)) =>
                {
                    return Err(format!("agents.{role}.deny: unknown action {action}"));
                }
                _ => {}
            }
        }
        for advisory in agent.rules.values() {
            let definitions = definitions_for(&base.resources, catalog, &advisory.resource)?;
            if definitions.is_empty()
                || definitions.iter().any(|(_, definition)| {
                    advisory
                        .when
                        .iter()
                        .any(|fact| !definition.advisory_facts.contains_key(fact))
                })
            {
                return Err(format!(
                    "agents.{role}.rules: advisory fact unavailable for this resource"
                ));
            }
        }
    }
    Ok(())
}

fn definitions_for<'a>(
    resources: &'a BTreeMap<String, ResourceDecl>,
    catalog: &'a Catalog,
    target: &Target,
) -> Result<Vec<(&'a str, &'a Definition)>, String> {
    match target {
        Target::Task(selector) => Ok(catalog
            .entries
            .iter()
            .filter(|(_, definition)| definition.task.as_deref() == Some(selector.as_str()))
            .map(|(name, definition)| (name.as_str(), definition))
            .collect()),
        Target::Named(name) => {
            let declaration = resources
                .get(name)
                .ok_or_else(|| format!("unknown resource {name}"))?;
            Ok(vec![(
                declaration.type_name.as_str(),
                catalog.definition(&declaration.type_name)?,
            )])
        }
    }
}

fn compatible<'a>(
    resources: &'a BTreeMap<String, ResourceDecl>,
    catalog: &'a Catalog,
    target: &Target,
    action: &str,
) -> Result<Vec<(&'a str, &'a Definition)>, String> {
    let definitions = definitions_for(resources, catalog, target)?;
    if definitions.is_empty()
        || definitions
            .iter()
            .any(|(_, definition)| !definition.actions.contains(action))
    {
        return Err(format!(
            "action {action} is incompatible with {}",
            target.as_str()
        ));
    }
    match target {
        Target::Task(selector) if selector == TASK_PULL_REQUEST && action == "open" => {
            return Err("open requires a new change declaration".into());
        }
        Target::Named(name) => {
            let declaration = resources
                .get(name)
                .ok_or_else(|| format!("unknown resource {name}"))?;
            if action == "delegate"
                || (catalog.definition(&declaration.type_name)?.selector == Selector::Change
                    && (action == "open") != declaration.base.is_some())
            {
                return Err(format!(
                    "action {action} is incompatible with selector for {name}"
                ));
            }
        }
        _ => {}
    }
    Ok(definitions)
}

fn valid_connection(connection: &TrustedConnection) -> bool {
    [
        &connection.host,
        &connection.scope,
        &connection.canonical_id,
    ]
    .into_iter()
    .all(|value| present(value))
}

fn present(value: &str) -> bool {
    !value.trim().is_empty() && !value.chars().any(char::is_control)
}

fn valid_ref(value: &str) -> bool {
    value
        .strip_prefix("refs/heads/")
        .is_some_and(|name| present(name) && !name.chars().any(char::is_whitespace))
}

fn protected_segment(segment: &str) -> bool {
    [".git", protected::AWB_HOME, ".agent-workbench"]
        .iter()
        .any(|name| segment.eq_ignore_ascii_case(name))
}

fn valid_segment(segment: &str) -> bool {
    !matches!(segment, "" | "." | "..")
        && !protected_segment(segment)
        && !segment.bytes().any(|byte| {
            matches!(byte, b'\\' | b':' | b'?' | b'[' | b']' | b'{' | b'}' | b'*')
                || byte.is_ascii_control()
        })
}

fn valid_pattern(pattern: &str) -> bool {
    pattern
        .split('/')
        .all(|segment| matches!(segment, "*" | "**") || valid_segment(segment))
}

fn workspace_matches(root: &Path, path: &Path, pattern: &str) -> bool {
    if !root.is_absolute()
        || !path.is_absolute()
        || !valid_pattern(pattern)
        || root
            .components()
            .any(|part| matches!(part, Component::CurDir | Component::ParentDir))
    {
        return false;
    }
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    let Some(parts) = relative
        .components()
        .map(|part| match part {
            Component::Normal(name) => name.to_str().filter(|segment| valid_segment(segment)),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
    else {
        return false;
    };
    if parts.is_empty() {
        return false;
    }
    let mut expected_path = root.to_path_buf();
    expected_path.extend(&parts);
    if expected_path.as_os_str() != path.as_os_str() {
        return false;
    }
    let mut matches = vec![false; parts.len() + 1];
    matches[0] = true;
    for segment in pattern.split('/') {
        if segment == "**" {
            for index in 1..matches.len() {
                matches[index] = matches[index] || matches[index - 1];
            }
        } else {
            for index in (1..matches.len()).rev() {
                matches[index] =
                    matches[index - 1] && (segment == "*" || segment == parts[index - 1]);
            }
            matches[0] = false;
        }
    }
    matches[parts.len()]
}
