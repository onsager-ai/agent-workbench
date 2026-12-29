use policy::engine::Effect as Disposition;
use policy::{
    Access, Actor, Branch, CiProof, Decision, DelegationApproval, DelegationRequest, DraftApproval,
    Effect, Evidence, FactEvidence, Identity, LayeredPolicy, Operation, OperationBinding, Permit,
    PolicyLayer, Resource, RetryState, ReviewProof, Scope, Source, Target, TaskBinding, TaskTarget,
    TrustedConnection, WorkspaceProof,
};
use std::collections::BTreeMap;

const DELEGATION: &str = include_str!("fixtures/delegation.yml");
const TEAM: &str = include_str!("fixtures/team.yml");
const ZONES: &str = include_str!("fixtures/control-zones.yml");
const RELEASE: &str = include_str!("fixtures/release.yml");
const RESTRICT: &str = include_str!("fixtures/restrict.yml");
const SHA: &str = "sha256:a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const OTHER_SHA: &str = "sha256:b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const BASE: &str = "refs/heads/main";
const TOPIC: &str = "refs/heads/storage-v2";
const ROOT: &str = "/work/demo";

fn host_path(value: &str) -> std::path::PathBuf {
    if cfg!(windows) {
        format!("C:{}", value.replace('/', "\\")).into()
    } else {
        value.into()
    }
}

fn connection(host: &str, scope: &str, id: &str) -> TrustedConnection {
    TrustedConnection {
        host: host.into(),
        scope: scope.into(),
        canonical_id: id.into(),
    }
}

fn github() -> TrustedConnection {
    connection("github.com", "repo-734", "github-repo-734")
}

fn local() -> TrustedConnection {
    connection("workspace.example", "repo-734", "local-repo-734")
}

fn task(role: &str) -> TaskBinding {
    TaskBinding {
        authority: "assignment-service".into(),
        task_id: "task-1".into(),
        session_id: format!("session-{role}"),
        assignment_tree: "publisher-tree".into(),
        principal: role.into(),
        role: role.into(),
        scope: "repo-734".into(),
        workspace: host_path(ROOT),
        connections: BTreeMap::from([
            ("project-github".into(), github()),
            ("project-local".into(), local()),
            (
                "analytics".into(),
                connection("analytics.example", "db-05", "tenant/db-05"),
            ),
            (
                "project-deploy".into(),
                connection("deploy.example", "project-21", "tenant/project-21"),
            ),
            (
                "demo-registry".into(),
                connection("registry.npmjs.org", "org-16", "registry/org-16"),
            ),
            (
                "publisher-wechat".into(),
                connection("wechat.example", "publisher-17", "wechat/publisher-17"),
            ),
        ]),
        selectors: BTreeMap::new(),
        ancestors: Vec::new(),
        ceiling: Vec::new(),
        native_read_only: false,
    }
}

fn object(type_name: &str, connection: TrustedConnection, id: &str) -> Resource {
    Resource {
        type_name: type_name.into(),
        identity: Identity::Object {
            connection,
            id: id.into(),
            base: None,
        },
    }
}

fn change(type_name: &str, connection: TrustedConnection, id: &str, base: &str) -> Resource {
    Resource {
        type_name: type_name.into(),
        identity: Identity::Object {
            connection,
            id: id.into(),
            base: Some(base.into()),
        },
    }
}

fn file(path: &str) -> Resource {
    Resource {
        type_name: "filesystem.file".into(),
        identity: Identity::Workspace {
            root: host_path(ROOT),
            path: host_path(path),
        },
    }
}

fn file_operation(path: &str) -> Operation {
    let mut operation = operation("write", file(path));
    operation.workspace_proof = Some(WorkspaceProof {
        absolute_request: host_path(path),
        verified: true,
    });
    operation
}

fn operation(action: &str, target: Resource) -> Operation {
    Operation {
        selector: None,
        binding: OperationBinding {
            action: action.into(),
            target,
            digest: None,
            source: None,
        },
        workspace_proof: None,
        child: None,
        evidence: Evidence::default(),
    }
}

fn exact(action: &str, target: Resource) -> Access {
    Access {
        action: action.into(),
        target: Scope::Exact(target),
    }
}

fn approve_operation(task: &mut TaskBinding, operation: &Operation) {
    task.ceiling.push(exact(
        &operation.binding.action,
        operation.binding.target.clone(),
    ));
}

fn attest(operation: &mut Operation, facts: &[(&str, bool)]) {
    operation.evidence.facts = Some(FactEvidence {
        binding: operation.binding.clone(),
        values: facts
            .iter()
            .map(|(fact, value)| ((*fact).to_owned(), *value))
            .collect(),
    });
}

fn bound(target: Resource, revision: Option<&str>, digest: Option<&str>) -> TaskTarget {
    TaskTarget {
        resource: target,
        revision: revision.map(str::to_owned),
        digest: digest.map(str::to_owned),
    }
}

fn policy(base: &str, restrictions: &[&str]) -> LayeredPolicy {
    LayeredPolicy::new(
        PolicyLayer::from_yaml(base).unwrap(),
        restrictions
            .iter()
            .map(|yaml| PolicyLayer::from_yaml(yaml).unwrap())
            .collect(),
    )
    .unwrap()
}

fn allowed(policy: &LayeredPolicy, task: &TaskBinding, action: &Operation) -> Permit {
    match policy.authorize(task, action) {
        Decision::Allow(permit) => *permit,
        Decision::Deny(reason) => panic!("{} unexpectedly denied: {reason}", action.binding.action),
    }
}

fn denied(policy: &LayeredPolicy, task: &TaskBinding, action: &Operation, reason: &str) {
    match policy.authorize(task, action) {
        Decision::Deny(message) => assert!(
            message.contains(reason),
            "{message:?} did not contain {reason:?}"
        ),
        Decision::Allow(permit) => panic!("unexpected permit for {:?}", permit.binding),
    }
}

#[test]
fn bundled_catalog_and_full_design_files_load() {
    let catalog = resources::Catalog::bundled().unwrap();
    assert!(catalog.entries.len() > 100);
    for base in [DELEGATION, TEAM, ZONES, RELEASE] {
        policy(base, &[]);
    }
    policy(ZONES, &[RESTRICT]);
    policy("rules: {github-polling: warn}", &[]);
    assert!(PolicyLayer::from_yaml("agents: {manager: {}, manager: {}}").is_err());
    assert!(PolicyLayer::from_yaml("agents: {manager: {can: null}}").is_err());
    assert!(PolicyLayer::from_yaml(
        "agents: {reader: {can: [{action: read, resource: '$task.unknown'}]}}"
    )
    .is_err());
    let base = PolicyLayer::from_yaml(TEAM).unwrap();
    let restriction = PolicyLayer::from_yaml("resources: {}\nagents: {other: {can: []}}").unwrap();
    assert!(LayeredPolicy::new(base, vec![restriction]).is_err());
}

#[test]
fn team_list_grants_match_either_view_on_the_pinned_connection() {
    let team = policy(TEAM, &[]);
    let mut pricing = task("pricing");
    pricing.native_read_only = true;
    for id in ["usage_daily", "model_rates"] {
        let mut query = operation(
            "query",
            object(
                "database.view",
                pricing.connections["analytics"].clone(),
                id,
            ),
        );
        approve_operation(&mut pricing, &query);
        allowed(&team, &pricing, &query);
        let other = connection("analytics.example", "db-05", "other-tenant/db-05");
        query.binding.target = object("database.view", other, id);
        approve_operation(&mut pricing, &query);
        denied(&team, &pricing, &query, "no effective grant");
    }
    let mut wrong = operation(
        "query",
        object(
            "database.view",
            pricing.connections["analytics"].clone(),
            "raw_events",
        ),
    );
    approve_operation(&mut pricing, &wrong);
    denied(&team, &pricing, &wrong, "no effective grant");
    wrong.binding.target = object(
        "database.view",
        pricing.connections["analytics"].clone(),
        "usage_daily",
    );
    pricing.native_read_only = false;
    denied(&team, &pricing, &wrong, "native read-only");
}

#[test]
fn canonical_workspace_path_is_checked_for_every_operation() {
    let delegation = policy(DELEGATION, &[]);
    let mut worker = task("migration");
    worker.ceiling.push(Access {
        action: "write".into(),
        target: Scope::Workspace {
            type_name: "filesystem.file".into(),
            root: host_path(ROOT),
            pattern: "**".into(),
        },
    });
    let mut write = file_operation("/work/demo/src/storage.rs");
    write.selector = Some(Target::Named("source".into()));
    allowed(&delegation, &worker, &write);
    write.workspace_proof.as_mut().unwrap().absolute_request = host_path("/work/demo/src/link.rs");
    denied(&delegation, &worker, &write, "outside the trusted binding");
    write.workspace_proof.as_mut().unwrap().absolute_request =
        host_path("/work/demo/src/storage.rs");
    write.workspace_proof.as_mut().unwrap().verified = false;
    denied(&delegation, &worker, &write, "outside the trusted binding");
    for path in [
        "/work/demo/src/../secret",
        "/work/demo/src/.GIT/config",
        "/work/demo/src/.awb/policy",
        "/work/demo-other/src/file",
        "/work/demo/src//alias",
    ] {
        denied(
            &delegation,
            &worker,
            &file_operation(path),
            "outside the trusted binding",
        );
    }
    denied(
        &delegation,
        &worker,
        &file_operation("/work/demo/drafts/file"),
        "no effective grant",
    );
}

#[test]
fn proposal_uses_the_observed_base_and_assigned_source_branch() {
    let delegation = policy(DELEGATION, &[]);
    let mut worker = task("migration");
    worker.selectors.insert(
        "$task.branch".into(),
        bound(object("git.branch", github(), TOPIC), None, None),
    );
    let mut open = operation(
        "open",
        Resource {
            type_name: "github.pull-request".into(),
            identity: Identity::Proposal {
                connection: github(),
                base: BASE.into(),
                head: Branch {
                    connection: github(),
                    full_ref: TOPIC.into(),
                },
            },
        },
    );
    open.selector = Some(Target::Named("proposal".into()));
    approve_operation(&mut worker, &open);
    allowed(&delegation, &worker, &open);
    for (base, head) in [(BASE, "refs/heads/sibling"), ("refs/heads/other", TOPIC)] {
        open.binding.target.identity = Identity::Proposal {
            connection: github(),
            base: base.into(),
            head: Branch {
                connection: github(),
                full_ref: head.into(),
            },
        };
        approve_operation(&mut worker, &open);
        denied(&delegation, &worker, &open, "requested selector");
    }
}

#[test]
fn named_pr_and_task_pr_keep_distinct_ids_and_scoped_denials() {
    let base = r#"
connections:
  project-github: {expect: {host: github.com, scope: repo-734}}
resources:
  older: {type: github.pull-request, connection: project-github, id: '12'}
  assigned: {type: github.pull-request, connection: project-github, id: '25'}
agents:
  reviewer:
    can:
    - {action: read, resource: [$task.pull-request, older]}
    deny:
    - {action: read, resource: older}
"#;
    let review = policy(base, &[]);
    let mut reviewer = task("reviewer");
    let assigned = change("github.pull-request", github(), "25", BASE);
    reviewer.selectors.insert(
        "$task.pull-request".into(),
        bound(assigned.clone(), Some("head-25"), None),
    );
    let mut read = operation("read", assigned);
    let mut revision = source();
    revision.revision = "head-25".into();
    read.binding.source = Some(revision);
    approve_operation(&mut reviewer, &read);
    allowed(&review, &reviewer, &read);
    read.selector = Some(Target::Named("older".into()));
    denied(&review, &reviewer, &read, "requested selector");
    read.binding.target = change("github.pull-request", github(), "12", BASE);
    approve_operation(&mut reviewer, &read);
    denied(&review, &reviewer, &read, "explicitly denied");
    read.selector = Some(Target::Task("$task.pull-request".into()));
    read.binding.target = change("github.pull-request", github(), "25", BASE);
    read.binding.source.as_mut().unwrap().revision = "stale-head".into();
    denied(&review, &reviewer, &read, "authenticated task binding");
}

#[test]
fn task_change_uses_the_assigned_service_type() {
    let policy = policy(DELEGATION, &[]);
    let mut reviewer = task("reviewer");
    reviewer.native_read_only = true;
    let gitlab = connection("gitlab.example", "repo-734", "gitlab-repo-734");
    let target = change("gitlab.merge-request", gitlab.clone(), "17", BASE);
    reviewer.selectors.insert(
        "$task.pull-request".into(),
        bound(target.clone(), Some("gitlab-head"), None),
    );
    let mut read = operation("read", target);
    read.selector = Some(Target::Task("$task.pull-request".into()));
    let mut revision = source();
    revision.repository = gitlab;
    revision.revision = "gitlab-head".into();
    read.binding.source = Some(revision);
    approve_operation(&mut reviewer, &read);
    allowed(&policy, &reviewer, &read);
    reviewer.selectors.clear();
    denied(&policy, &reviewer, &read, "not bound");
}

#[test]
fn delegation_requires_independent_approval_and_carries_ancestry() {
    let policy = policy(DELEGATION, &[]);
    let mut manager = task("manager");
    let mut dispatch = operation("delegate", manager.assignment());
    approve_operation(&mut manager, &dispatch);
    let write = file_operation("/work/demo/src/storage.rs");
    approve_operation(&mut manager, &write);
    denied(&policy, &manager, &write, "no effective grant");

    let ceiling = vec![Access {
        action: "write".into(),
        target: Scope::Workspace {
            type_name: "filesystem.file".into(),
            root: host_path(ROOT),
            pattern: "src/**".into(),
        },
    }];
    dispatch.child = Some(DelegationRequest {
        role: "migration".into(),
        scope: manager.scope.clone(),
        workspace: manager.workspace.clone(),
        ceiling: ceiling.clone(),
        isolated_launch_supported: true,
        native_read_only_supported: false,
    });
    denied(&policy, &manager, &dispatch, "approval is missing");
    dispatch.evidence.delegation = Some(DelegationApproval {
        authority: manager.authority.clone(),
        task_id: manager.task_id.clone(),
        parent_session: manager.session_id.clone(),
        parent_role: manager.role.clone(),
        scope: manager.scope.clone(),
        workspace: manager.workspace.clone(),
        role: "migration".into(),
        ceiling,
        current_user_approval: true,
    });
    let grant = allowed(&policy, &manager, &dispatch).child.unwrap();
    assert_eq!(grant.parent_session, manager.session_id);
    assert_eq!(grant.ancestors, vec![String::from("manager")]);
    let mut worker = task(&grant.role);
    worker.ancestors.clone_from(&grant.ancestors);
    worker.ceiling.clone_from(&grant.ceiling);
    grant.validate_session(&worker).unwrap();
    worker.scope = "another-project".into();
    assert!(grant.validate_session(&worker).is_err());
    worker.scope.clone_from(&grant.scope);
    allowed(&policy, &worker, &write);
    denied(
        &policy,
        &worker,
        &file_operation("/work/demo/drafts/storage.rs"),
        "outside the authenticated assignment",
    );

    dispatch.child.as_mut().unwrap().workspace = host_path("/other/checkout");
    denied(&policy, &manager, &dispatch, "not independently authorized");
    dispatch.child.as_mut().unwrap().workspace = manager.workspace.clone();
    dispatch.evidence.delegation.as_mut().unwrap().task_id = "different-task".into();
    denied(&policy, &manager, &dispatch, "not independently authorized");
    dispatch
        .evidence
        .delegation
        .as_mut()
        .unwrap()
        .task_id
        .clone_from(&manager.task_id);
    dispatch
        .child
        .as_mut()
        .unwrap()
        .ceiling
        .push(exact("write", file("/work/demo/drafts/storage.rs")));
    denied(&policy, &manager, &dispatch, "ceiling exceeds");
}

#[test]
fn descendants_inherit_denials_and_read_only_even_from_restrictions() {
    let mut worker = task("migration");
    worker.ancestors.push("manager".into());
    let write = file_operation("/work/demo/src/storage.rs");
    approve_operation(&mut worker, &write);
    let scoped = "agents: {manager: {deny: [{action: write, resource: source}]}}";
    denied(
        &policy(DELEGATION, &[scoped, "agents: {manager: {deny: []}}"]),
        &worker,
        &write,
        "explicitly denied",
    );
    let read_only = "agents: {manager: {access: read-only}}";
    worker.native_read_only = true;
    denied(
        &policy(DELEGATION, &[read_only]),
        &worker,
        &write,
        "native read-only",
    );
    worker.native_read_only = false;
    let empty = "agents: {migration: {can: []}}";
    denied(
        &policy(DELEGATION, &[empty]),
        &worker,
        &write,
        "no effective grant",
    );
}

#[test]
fn retry_limit_is_capped_only_by_matching_grants_and_shared_use() {
    let mut base = PolicyLayer::from_yaml(DELEGATION).unwrap();
    base.resources.insert(
        "other-build".into(),
        schema::ResourceDecl {
            type_name: "ci.job".into(),
            connection: Some("project-github".into()),
            id: Some("other".into()),
            root: None,
            path: None,
            base: None,
            head: None,
            digest: None,
        },
    );
    let mut manager = task("manager");
    let job = object("ci.job", github(), "assigned-job-1");
    manager.selectors.insert(
        "$task.build".into(),
        bound(job.clone(), Some("reviewed-head"), Some(SHA)),
    );
    let mut retry = operation("retry", job);
    retry.binding.source = Some(source());
    retry.binding.digest = Some(SHA.into());
    attest(
        &mut retry,
        &[("runner-lost", true), ("no-active-run", true)],
    );
    retry.evidence.retry = Some(RetryState {
        binding: retry.binding.clone(),
        used: 0,
        atomic_limit_supported: true,
    });
    approve_operation(&mut manager, &retry);
    let mut other = PolicyLayer::from_yaml(
        "agents: {manager: {can: [{action: retry, resource: '$task.build'}, {action: retry, resource: other-build, limit: 0}]}}",
    ).unwrap();
    let policy = LayeredPolicy::new(base.clone(), vec![other.clone()]).unwrap();
    assert_eq!(allowed(&policy, &manager, &retry).limit, Some(1));
    retry.evidence.retry.as_mut().unwrap().used = 1;
    denied(&policy, &manager, &retry, "shared operation limit");
    retry.evidence.retry.as_mut().unwrap().used = 0;
    retry
        .evidence
        .retry
        .as_mut()
        .unwrap()
        .atomic_limit_supported = false;
    denied(&policy, &manager, &retry, "shared operation limit");
    retry
        .evidence
        .retry
        .as_mut()
        .unwrap()
        .atomic_limit_supported = true;
    other
        .agents
        .get_mut("manager")
        .unwrap()
        .can
        .as_mut()
        .unwrap()[0]
        .limit = Some(0);
    denied(
        &LayeredPolicy::new(base, vec![other]).unwrap(),
        &manager,
        &retry,
        "shared operation limit",
    );
    retry.binding.digest = Some(OTHER_SHA.into());
    denied(&policy, &manager, &retry, "authenticated task binding");
}

fn actor(name: &str, tree: &str) -> Actor {
    Actor {
        principal: name.into(),
        assignment_tree: tree.into(),
    }
}

fn source() -> Source {
    Source {
        repository: github(),
        revision: "reviewed-head".into(),
        base: BASE.into(),
        base_revision: "protected-base".into(),
        author: actor("writer", "author-tree"),
    }
}

fn reviewed_operation(task: &TaskBinding, action: &str, target: Resource) -> Operation {
    let mut operation = operation(action, target);
    operation.binding.source = Some(source());
    operation.binding.digest = Some(SHA.into());
    operation.evidence.review = Some(ReviewProof {
        binding: operation.binding.clone(),
        reviewer: actor("project-maintainer", "independent-tree"),
        publisher: actor(&task.principal, &task.assignment_tree),
        current_independent_approval: true,
    });
    operation.evidence.ci = Some(CiProof {
        binding: operation.binding.clone(),
        required: BTreeMap::from([("build-and-test".into(), "protected-definition".into())]),
        successful: BTreeMap::from([("build-and-test".into(), "protected-definition".into())]),
        skipped: Default::default(),
        current_protected_policy: true,
    });
    operation
}

#[test]
fn release_publishes_only_the_reviewed_and_tested_bytes_to_the_pinned_target() {
    let release = policy(RELEASE, &[]);
    let mut publisher = task("publisher");
    let package = object(
        "package.version",
        publisher.connections["demo-registry"].clone(),
        "@sample/awb@0.3.9",
    );
    let publish = reviewed_operation(&publisher, "publish", package);
    approve_operation(&mut publisher, &publish);
    assert!(allowed(&release, &publisher, &publish)
        .effects
        .contains(&Effect::Publishes));

    let mut own_revision = publish.clone();
    own_revision.binding.source.as_mut().unwrap().author = actor("publisher", "publisher-tree");
    own_revision.evidence.review.as_mut().unwrap().binding = own_revision.binding.clone();
    own_revision.evidence.ci.as_mut().unwrap().binding = own_revision.binding.clone();
    allowed(&release, &publisher, &own_revision);

    let mut changed = publish.clone();
    changed.binding.digest = Some(OTHER_SHA.into());
    denied(&release, &publisher, &changed, "no effective grant");
    for stale in ["revision", "base", "base revision", "target"] {
        let mut changed = publish.clone();
        let proof = changed.evidence.review.as_mut().unwrap();
        match stale {
            "revision" => proof.binding.source.as_mut().unwrap().revision = "previous-head".into(),
            "base" => proof.binding.source.as_mut().unwrap().base = "refs/heads/other".into(),
            "base revision" => {
                proof.binding.source.as_mut().unwrap().base_revision = "old-base".into()
            }
            _ => {
                proof.binding.target = object(
                    "package.version",
                    publisher.connections["demo-registry"].clone(),
                    "@sample/other@0.3.9",
                )
            }
        }
        denied(&release, &publisher, &changed, "reviewed");
    }
    for tree in ["publisher-tree", "author-tree"] {
        let mut changed = publish.clone();
        changed
            .evidence
            .review
            .as_mut()
            .unwrap()
            .reviewer
            .assignment_tree = tree.into();
        denied(&release, &publisher, &changed, "reviewed");
    }
    let mut changed = publish.clone();
    changed.evidence.review = None;
    attest(&mut changed, &[("reviewed", true)]);
    denied(&release, &publisher, &changed, "reviewed");
    let mut changed = publish.clone();
    changed
        .evidence
        .ci
        .as_mut()
        .unwrap()
        .skipped
        .insert("build-and-test".into());
    denied(&release, &publisher, &changed, "ci-passed");
    let mut changed = publish.clone();
    changed
        .evidence
        .ci
        .as_mut()
        .unwrap()
        .successful
        .insert("build-and-test".into(), "branch-edited-definition".into());
    denied(&release, &publisher, &changed, "ci-passed");
    let mut changed = publish.clone();
    changed.evidence.ci.as_mut().unwrap().binding.digest = Some(OTHER_SHA.into());
    denied(&release, &publisher, &changed, "ci-passed");
}

#[test]
fn restriction_adds_a_change_window_and_removes_publication() {
    let restricted = policy(ZONES, &[RESTRICT]);
    let unrestricted = policy(ZONES, &[]);
    let mut manager = task("manager");
    let environment = object(
        "release.environment",
        manager.connections["project-deploy"].clone(),
        "env-42",
    );
    let mut deploy = reviewed_operation(&manager, "deploy", environment);
    approve_operation(&mut manager, &deploy);
    allowed(&unrestricted, &manager, &deploy);
    denied(&restricted, &manager, &deploy, "change-window");
    attest(&mut deploy, &[("change-window", true)]);
    allowed(&restricted, &manager, &deploy);

    let account = object(
        "publish.account",
        manager.connections["publisher-wechat"].clone(),
        "wx-21",
    );
    let mut publish = operation("publish", account);
    publish.binding.digest = Some(SHA.into());
    approve_operation(&mut manager, &publish);
    publish.evidence.draft = Some(DraftApproval {
        binding: publish.binding.clone(),
        approver: actor("draft-owner", "independent-owner"),
        publisher: actor("manager", "publisher-tree"),
        current: true,
    });
    allowed(&unrestricted, &manager, &publish);
    denied(&restricted, &manager, &publish, "no effective grant");
    publish.binding.digest = Some(OTHER_SHA.into());
    denied(&unrestricted, &manager, &publish, "approved-draft");
}

#[test]
fn installer_upgrade_fails_when_a_catalog_fact_or_deployment_authority_is_missing() {
    let unrestricted = policy(ZONES, &[]);
    let restricted = policy(ZONES, &["agents: {manager: {deny: [{effect: deploys}]}}"]);
    let mut manager = task("manager");
    let installer = connection("installer.example", "host-07", "enrolled-installer");
    manager
        .connections
        .insert("awb-installer".into(), installer.clone());
    let mut upgrade = operation(
        "upgrade",
        object("awb.installation", installer, "host-07/awb"),
    );
    approve_operation(&mut manager, &upgrade);
    attest(&mut upgrade, &[("verified-patch", true)]);
    denied(&unrestricted, &manager, &upgrade, "recovery-ready");
    // One attested failure and one missing fact, in both evaluation orders.
    for failed in ["verified-patch", "recovery-ready"] {
        attest(&mut upgrade, &[(failed, false)]);
        let finding = unrestricted
            .authorize_with_finding(&manager, &upgrade)
            .unwrap_err();
        assert_eq!(finding.source, "catalog.requires");
        assert_eq!(finding.effect, Disposition::Deny);
        assert_eq!(
            finding.reason,
            format!("required operation condition is false: {failed}")
        );
        assert_eq!(
            unrestricted.authorize(&manager, &upgrade),
            Decision::Deny(finding.reason)
        );
    }
    attest(
        &mut upgrade,
        &[("verified-patch", true), ("recovery-ready", true)],
    );
    assert!(allowed(&unrestricted, &manager, &upgrade)
        .effects
        .contains(&Effect::Deploys));
    denied(&restricted, &manager, &upgrade, "explicitly denied");
}

const DEPLOY_DEFAULT: &str = "
agents:
  manager:
    defaults: [{resource: release.environment, action: deploy, effect: allow}]
";

#[test]
fn category_default_requires_an_exact_assignment_and_catalog_evidence() {
    let policy = policy(DEPLOY_DEFAULT, &[]);
    let mut manager = task("manager");
    let environment = object(
        "release.environment",
        manager.connections["project-deploy"].clone(),
        "env-42",
    );
    let deploy = reviewed_operation(&manager, "deploy", environment);

    denied(
        &policy,
        &manager,
        &deploy,
        "outside the authenticated assignment",
    );
    approve_operation(&mut manager, &deploy);
    let (permit, finding) = policy.authorize_with_finding(&manager, &deploy).unwrap();
    assert_eq!(finding.effect, Disposition::Allow);
    assert_eq!(finding.source, "layer[0].agents.manager.defaults");
    assert_eq!(
        policy.authorize(&manager, &deploy),
        Decision::Allow(Box::new(permit))
    );

    let mut missing_ci = deploy.clone();
    missing_ci.evidence.ci = None;
    attest(&mut missing_ci, &[("ci-passed", true)]);
    let finding = policy
        .authorize_with_finding(&manager, &missing_ci)
        .unwrap_err();
    assert_eq!(finding.effect, Disposition::Ask);
    assert_eq!(finding.source, "catalog.requires");
    assert!(finding.reason.contains("ci-passed"));
    assert_eq!(
        policy.authorize(&manager, &missing_ci),
        Decision::Deny(finding.reason)
    );

    let mut unknown = deploy.clone();
    unknown
        .evidence
        .observed_effects
        .insert(Effect::Other("unclassified".into()));
    denied(&policy, &manager, &unknown, "unknown effect");

    let read = operation("read", deploy.binding.target.clone());
    approve_operation(&mut manager, &read);
    denied(&policy, &manager, &read, "no effective grant");
}

#[test]
fn overlays_can_restrict_defaults_and_add_conditions() {
    let base = format!(
        "{DEPLOY_DEFAULT}  owner: {{}}
connections:
  project-deploy:
    expect: {{host: deploy.example, scope: project-21}}
resources:
  environment:
    type: release.environment
    connection: project-deploy
    id: env-42
"
    );
    let overlay = "
agents:
  manager:
    can: [{resource: environment, action: deploy, when: [change-window]}]
";
    let ancestor = "
agents:
  owner:
    can: [{resource: environment, action: deploy, when: [change-window]}]
";
    let narrowed = policy(&base, &[overlay]);
    let mut manager = task("manager");
    let environment = object(
        "release.environment",
        manager.connections["project-deploy"].clone(),
        "env-42",
    );
    let mut deploy = reviewed_operation(&manager, "deploy", environment);
    approve_operation(&mut manager, &deploy);
    let missing = narrowed
        .authorize_with_finding(&manager, &deploy)
        .unwrap_err();
    assert_eq!(missing.effect, Disposition::Ask);
    assert_eq!(missing.source, "layer[1].agents.manager.can");
    assert_eq!(
        narrowed.authorize(&manager, &deploy),
        Decision::Deny(missing.reason.clone())
    );

    let inherited = policy(&base, &["agents: {owner: {}}", ancestor]);
    manager.ancestors.push("owner".into());
    let refused = |operation: &Operation, effect, reason: &str| {
        let finding = inherited
            .authorize_with_finding(&manager, operation)
            .unwrap_err();
        assert_eq!(finding.effect, effect);
        assert_eq!(finding.source, "layer[2].agents.owner.can");
        assert_eq!(finding.reason, reason);
        assert_eq!(
            inherited.authorize(&manager, operation),
            Decision::Deny(finding.reason)
        );
    };
    assert_eq!(
        missing.reason,
        "required operation evidence is missing or stale: change-window"
    );
    refused(&deploy, Disposition::Ask, &missing.reason);
    attest(&mut deploy, &[("change-window", false)]);
    let failed = "required operation condition is false: change-window";
    refused(&deploy, Disposition::Deny, failed);
    let mut mixed = deploy.clone();
    mixed.evidence.ci = None;
    refused(&mixed, Disposition::Deny, failed);
    let mut stale = deploy.clone();
    stale.evidence.facts.as_mut().unwrap().binding.action = "read".into();
    refused(&stale, Disposition::Ask, &missing.reason);
    attest(&mut deploy, &[("change-window", true)]);
    allowed(&narrowed, &manager, &deploy);
    allowed(&inherited, &manager, &deploy);

    let blocked = policy(
        &base,
        &[
            overlay,
            "
agents:
  manager:
    defaults: [{resource: release.environment, action: deploy, effect: deny}]
",
        ],
    );
    denied(&blocked, &manager, &deploy, "category is denied");

    let base = PolicyLayer::from_yaml(&base).unwrap();
    let widening = PolicyLayer::from_yaml(DEPLOY_DEFAULT).unwrap();
    assert!(LayeredPolicy::new(base, vec![widening]).is_err());
}

#[test]
fn category_default_cannot_bypass_an_explicit_grants_target() {
    let base = "
resources:
  source: {type: filesystem.file, root: '$task.workspace', path: 'src/**'}
agents:
  editor:
    defaults: [{resource: filesystem.file, action: write, effect: allow}]
    can: [{resource: source, action: write}]
";
    let policy = policy(base, &[]);
    let mut editor = task("editor");
    let source = file_operation("/work/demo/src/lib.rs");
    let outside = file_operation("/work/demo/outside.rs");
    approve_operation(&mut editor, &source);
    approve_operation(&mut editor, &outside);
    allowed(&policy, &editor, &source);
    denied(&policy, &editor, &outside, "no effective grant");
}

#[test]
fn workspace_preflight_cannot_use_an_authenticated_assignment_default() {
    let base = "
agents:
  editor:
    defaults: [{resource: filesystem.file, action: write, effect: allow}]
";
    let policy = policy(base, &[]);
    let mut editor = task("editor");
    let write = file_operation("/work/demo/src/lib.rs");
    approve_operation(&mut editor, &write);
    allowed(&policy, &editor, &write);
    assert!(policy.restrict_workspace("editor", &write.binding).is_err());
}

#[test]
fn defaults_reject_incompatible_catalog_categories() {
    let base = PolicyLayer::from_yaml(
        "
agents:
  editor:
    defaults: [{resource: filesystem.file, action: deploy, effect: allow}]
",
    )
    .unwrap();
    assert!(LayeredPolicy::new(base, vec![]).is_err());
}

#[test]
fn a_default_allow_keeps_inherited_effect_denials() {
    let base = "
agents:
  manager:
    deny: [{effect: deletes}]
  editor:
    defaults: [{resource: filesystem.file, action: write, effect: allow}]
";
    let policy = policy(base, &[]);
    let mut editor = task("editor");
    editor.ancestors.push("manager".into());
    let mut write = file_operation("/work/demo/src/lib.rs");
    approve_operation(&mut editor, &write);
    allowed(&policy, &editor, &write);
    write.evidence.observed_effects.insert(Effect::Deletes);
    denied(&policy, &editor, &write, "explicitly denied");
}

#[test]
fn a_writer_default_keeps_inherited_category_denials_and_read_only() {
    let base = "
agents:
  manager: {}
  editor:
    defaults: [{resource: filesystem.file, action: write, effect: allow}]
";
    let mut editor = task("editor");
    editor.ancestors.push("manager".into());
    let write = file_operation("/work/demo/src/lib.rs");
    approve_operation(&mut editor, &write);
    let category_denied = policy(
        base,
        &["agents: {manager: {defaults: [{resource: filesystem.file, action: write, effect: deny}]}}"],
    );
    denied(&category_denied, &editor, &write, "category is denied");
    let finding = category_denied
        .authorize_with_finding(&editor, &write)
        .unwrap_err();
    assert_eq!(finding.source, "layer[1].agents.manager.defaults");
    assert_eq!(finding.effect, Disposition::Deny);

    let read_only = policy(base, &["agents: {manager: {access: read-only}}"]);
    denied(&read_only, &editor, &write, "native read-only");
    editor.native_read_only = true;
    denied(&read_only, &editor, &write, "native read-only");
}

#[test]
fn explicit_can_remains_effective_under_a_base_deny_default() {
    let base = "
resources:
  source: {type: filesystem.file, root: '$task.workspace', path: 'src/**'}
agents:
  editor:
    defaults: [{resource: filesystem.file, action: write, effect: deny}]
    can: [{resource: source, action: write}]
";
    let policy = policy(base, &[]);
    let mut editor = task("editor");
    let source = file_operation("/work/demo/src/lib.rs");
    let outside = file_operation("/work/demo/outside.rs");
    approve_operation(&mut editor, &source);
    approve_operation(&mut editor, &outside);
    allowed(&policy, &editor, &source);
    denied(&policy, &editor, &outside, "no effective grant");
    let finding = policy
        .authorize_with_finding(&editor, &outside)
        .unwrap_err();
    assert_eq!(finding.source, "layer[0].agents.editor.defaults");
    assert_eq!(finding.effect, Disposition::Deny);
}

#[test]
fn a_default_allow_for_artifacts_requires_task_bound_bytes() {
    let base = "
agents:
  publisher:
    defaults: [{resource: package.version, action: publish, effect: allow}]
";
    let policy = policy(base, &[]);
    let mut publisher = task("publisher");
    let package = object(
        "package.version",
        publisher.connections["demo-registry"].clone(),
        "@sample/awb@0.3.9",
    );
    let publish = reviewed_operation(&publisher, "publish", package.clone());
    approve_operation(&mut publisher, &publish);
    denied(&policy, &publisher, &publish, "no effective grant");

    publisher
        .selectors
        .insert("published-artifact".into(), bound(package, None, Some(SHA)));
    allowed(&policy, &publisher, &publish);
    let mut different_bytes = publish;
    different_bytes.binding.digest = Some(OTHER_SHA.into());
    denied(
        &policy,
        &publisher,
        &different_bytes,
        "authenticated task binding",
    );
}

#[test]
fn authorization_identifies_inherited_denials_and_redacts_unsupported_input() {
    let base = "
resources:
  source: {type: filesystem.file, root: '$task.workspace', path: 'src/**'}
agents:
  editor:
    can: [{action: write, resource: source}]
  owner: {}
";
    let deny = "agents: {owner: {deny: [write]}}";
    let no_rules = "agents: {owner: {}}";
    let mut editor = task("editor");
    editor.ancestors.push("owner".into());
    let write = file_operation("/work/demo/src/lib.rs");
    approve_operation(&mut editor, &write);

    let unrestricted = policy(base, &[]);
    let (_, grant) = unrestricted
        .authorize_with_finding(&editor, &write)
        .unwrap();
    assert_eq!(grant.effect, Disposition::Allow);
    assert_eq!(grant.source, "layer[0].agents.editor.can");

    let first = policy(base, &[deny, deny]);
    let second = policy(base, &[no_rules, deny]);
    let a = first.authorize_with_finding(&editor, &write).unwrap_err();
    let b = second.authorize_with_finding(&editor, &write).unwrap_err();
    assert_eq!(a.effect, Disposition::Deny);
    assert_eq!(b.effect, Disposition::Deny);
    assert_eq!(a.reason, b.reason);
    assert_eq!(a.source, "layer[1].agents.owner.deny");
    assert_eq!(b.source, "layer[2].agents.owner.deny");
    assert_eq!(first.authorize(&editor, &write), Decision::Deny(a.reason));

    let mut unsupported = write;
    unsupported.binding.target.type_name = "private-input-marker".into();
    let finding = first
        .authorize_with_finding(&editor, &unsupported)
        .unwrap_err();
    assert_eq!(finding.effect, Disposition::Deny);
    assert_eq!(finding.source, "operation.binding");
    assert_eq!(finding.reason, "unknown resource type");
}
