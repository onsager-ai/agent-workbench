//! Role advisories over observations from a host's existing authorized view.

use super::{
    minimum_effects, Catalog, LayeredPolicy, OperationBinding, Target, TaskBinding, TaskTarget,
};
use crate::{evaluate, Agent, Finding, Observation, Policy, Rule, Sources};
use std::collections::{BTreeMap, BTreeSet};

const READ_DENIED: &str = "Read access denied.";

/// A source response authenticated by the host for one advisory selector.
pub enum ResponsibilitySource<'a> {
    Denied,
    Visible {
        /// Assignment for which the source authorized the existing read.
        assignment: &'a TaskBinding,
        /// Resolved target actually read, including any task revision and digest.
        target: &'a TaskTarget,
        supported_facts: &'a [String],
        /// Only visible observations from this read. The source attests item
        /// identity, freshness and hold status. A single-item source attests
        /// that its opaque observation ID refers to the exact target.
        observations: &'a [Observation],
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponsibilityFinding {
    pub finding: Finding,
    /// A unique visible snapshot was stale. Missing or conflicting facts
    /// retain the evaluator's Unknown outcome without this flag.
    pub stale: bool,
}

impl LayeredPolicy {
    /// Evaluate the current assignment's embedded rules. Only a trusted host
    /// may call this with a fresh authenticated assignment and source responses.
    /// Each source key is a policy selector. Missing or unverifiable read
    /// bindings fail closed. An empty visible view yields no item findings.
    /// The result contains advice only and supplies no operation evidence.
    pub fn evaluate_responsibilities(
        &self,
        task: &TaskBinding,
        sources: &BTreeMap<String, ResponsibilitySource<'_>>,
    ) -> Result<Vec<ResponsibilityFinding>, String> {
        if !task.valid()
            || task
                .ancestors
                .iter()
                .any(|role| !self.base.agents.contains_key(role))
        {
            return Err(READ_DENIED.into());
        }
        let agent = self.base.agents.get(&task.role).ok_or(READ_DENIED)?;
        let selectors: BTreeSet<_> = agent.rules.values().map(|rule| &rule.resource).collect();
        let catalog = Catalog::bundled()?;

        // Resolve and check every read before inspecting any facts or contracts.
        let mut visible = Vec::new();
        for selector in selectors {
            let name = selector.as_str();
            let Some(ResponsibilitySource::Visible {
                assignment,
                target,
                supported_facts,
                observations,
            }) = sources.get(name)
            else {
                return Err(READ_DENIED.into());
            };
            if *assignment != task
                || matches!(selector, Target::Task(key) if task.selectors.get(key) != Some(*target))
            {
                return Err(READ_DENIED.into());
            }
            let binding = OperationBinding {
                action: "read".into(),
                target: target.resource.clone(),
                digest: target.digest.clone(),
                source: None,
            };
            binding
                .target
                .validate(catalog, task, "read", None)
                .map_err(|_| READ_DENIED)?;
            if !self
                .matches(Some(task), selector, &binding)
                .map_err(|_| READ_DENIED)?
            {
                return Err(READ_DENIED.into());
            }
            let definition = catalog
                .definition(&binding.target.type_name)
                .map_err(|_| READ_DENIED)?;
            self.check_denials(
                &task.role,
                &task.ancestors,
                Some(task),
                &binding,
                &minimum_effects(definition, "read").collect(),
            )
            .map_err(|_| READ_DENIED)?;
            visible.push((name, definition, *supported_facts, *observations));
        }

        let mut contracts = Sources::new();
        let mut observations = Vec::new();
        let mut stale = BTreeMap::new();
        for (name, definition, supported_facts, items) in visible {
            contracts.insert(
                name.to_owned(),
                supported_facts
                    .iter()
                    .filter(|fact| definition.advisory_facts.contains_key(*fact))
                    .cloned()
                    .collect(),
            );
            for item in items {
                if item.resource != name {
                    return Err("observation does not match its bound advisory selector".into());
                }
                if definition.observation_unit.as_deref() == Some("single-item")
                    && items.first().is_some_and(|first| item.id != first.id)
                {
                    return Err("single-item advisory source returned multiple identities".into());
                }
                stale
                    .entry((name, item.id.as_str()))
                    .and_modify(|value| *value = false)
                    .or_insert(!item.current);
                observations.push(item.clone());
            }
        }
        let policy = Policy {
            agents: BTreeMap::from([(
                task.role.clone(),
                Agent {
                    rules: agent
                        .rules
                        .iter()
                        .map(|(name, rule)| {
                            (
                                name.clone(),
                                Rule {
                                    resource: rule.resource.as_str().to_owned(),
                                    when: rule.when.clone(),
                                    warn: rule.warn.clone(),
                                },
                            )
                        })
                        .collect(),
                },
            )]),
        };
        let findings = evaluate(&policy, &contracts, &task.role, &observations)?;
        Ok(findings
            .into_iter()
            .map(|finding| {
                let resource = agent.rules[&finding.rule].resource.as_str();
                ResponsibilityFinding {
                    stale: stale[&(resource, finding.id.as_str())],
                    finding,
                }
            })
            .collect())
    }
}
