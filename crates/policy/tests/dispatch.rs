use policy::dispatch::{
    dispatch, dispatch_delegated, CommitChecks, CurrentDelegation, DispatchError, ServiceAdapter,
    ServiceCommit, ServiceObservation,
};
use policy::engine::{
    AuthorizationAudit, AuthorizationCheck, AuthorizationPhase, Effect as Disposition,
};
use policy::{
    Access, Actor, BoundDelegation, CiProof, ConfirmedRun, DelegationApproval, DelegationRequest,
    Effect, Evidence, FactEvidence, HeldChild, Identity, LayeredPolicy, Operation,
    OperationBinding, PolicyLayer, Resource, RetryState, ReviewProof, Scope, Source, TaskBinding,
    TaskTarget, TrustedConnection,
};
use std::{cell::RefCell, path::PathBuf};

const RELEASE: &str = include_str!("fixtures/release.yml");
const ZONES: &str = include_str!("fixtures/control-zones.yml");
const SHA: &str = "sha256:a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const OTHER_SHA: &str = "sha256:b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const DELEGATED_SERVICE: &str = r#"
connections:
  project-deploy:
    expect: {host: deploy.example, scope: project-21}
resources:
  staging: {type: release.environment, connection: project-deploy, id: env-42}
agents:
  manager:
    can:
    - {action: delegate, resource: '$task.assignment', role: worker}
    - {action: retry, resource: '$task.build', limit: 1}
    - {action: deploy, resource: staging, when: [change-window]}
    deny:
    - {effect: deletes}
  worker:
    run: {harness: codex, model: test-worker}
    defaults:
    - {resource: ci.job, action: retry, effect: allow}
    - {resource: release.environment, action: deploy, effect: allow}
"#;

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

fn connection(host: &str, scope: &str) -> TrustedConnection {
    TrustedConnection {
        host: host.into(),
        scope: scope.into(),
        canonical_id: format!("{host}/{scope}"),
    }
}

fn github() -> TrustedConnection {
    connection("github.com", "repo-734")
}

fn actor(principal: &str) -> Actor {
    Actor {
        principal: principal.into(),
        assignment_tree: format!("{principal}-tree"),
    }
}

fn task(role: &str) -> TaskBinding {
    let actor = actor(role);
    TaskBinding {
        authority: "assignments".into(),
        task_id: "task-1".into(),
        session_id: "session-1".into(),
        assignment_tree: actor.assignment_tree,
        principal: actor.principal,
        role: role.into(),
        scope: "repo-734".into(),
        workspace: if cfg!(windows) {
            PathBuf::from(r"C:\work\demo")
        } else {
            PathBuf::from("/work/demo")
        },
        connections: [
            ("project-github".into(), github()),
            (
                "demo-registry".into(),
                connection("registry.npmjs.org", "org-16"),
            ),
            (
                "awb-installer".into(),
                connection("installer.example", "host-07"),
            ),
            (
                "project-deploy".into(),
                connection("deploy.example", "project-21"),
            ),
        ]
        .into(),
        selectors: Default::default(),
        ancestors: vec![],
        ceiling: vec![],
        native_read_only: false,
    }
}

fn operation(action: &str, type_name: &str, connection: TrustedConnection, id: &str) -> Operation {
    Operation {
        selector: None,
        binding: OperationBinding {
            action: action.into(),
            target: Resource {
                type_name: type_name.into(),
                identity: Identity::Object {
                    connection,
                    id: id.into(),
                    base: None,
                },
            },
            digest: None,
            source: None,
        },
        workspace_proof: None,
        child: None,
        evidence: Evidence::default(),
    }
}

fn source() -> Source {
    Source {
        repository: github(),
        revision: "reviewed-head".into(),
        base: "refs/heads/main".into(),
        base_revision: "protected-base".into(),
        author: actor("writer"),
    }
}

fn attest(operation: &mut Operation, facts: &[&str]) {
    operation.evidence.facts = Some(FactEvidence {
        binding: operation.binding.clone(),
        values: facts.iter().map(|fact| ((*fact).into(), true)).collect(),
    });
}

fn reviewed(task: &TaskBinding, operation: &mut Operation) {
    operation.binding.digest = Some(SHA.into());
    operation.binding.source = Some(source());
    operation.evidence.review = Some(ReviewProof {
        binding: operation.binding.clone(),
        reviewer: actor("independent-maintainer"),
        publisher: Actor {
            principal: task.principal.clone(),
            assignment_tree: task.assignment_tree.clone(),
        },
        current_independent_approval: true,
    });
    operation.evidence.ci = Some(CiProof {
        binding: operation.binding.clone(),
        required: [("build-and-test".into(), "protected-definition".into())].into(),
        successful: [("build-and-test".into(), "protected-definition".into())].into(),
        skipped: Default::default(),
        current_protected_policy: true,
    });
}

fn publish(task: &TaskBinding) -> Operation {
    let mut publish = operation(
        "publish",
        "package.version",
        task.connections["demo-registry"].clone(),
        "@sample/awb@0.3.9",
    );
    reviewed(task, &mut publish);
    publish
}

fn retry(task: &mut TaskBinding) -> Operation {
    let mut retry = operation("retry", "ci.job", github(), "original-job");
    retry.binding.digest = Some(SHA.into());
    retry.binding.source = Some(source());
    task.selectors.insert(
        "$task.build".into(),
        TaskTarget {
            resource: retry.binding.target.clone(),
            revision: Some("reviewed-head".into()),
            digest: Some(SHA.into()),
        },
    );
    attest(&mut retry, &["runner-lost", "no-active-run"]);
    retry.evidence.retry = Some(RetryState {
        binding: retry.binding.clone(),
        used: 0,
        atomic_limit_supported: true,
    });
    retry
}

struct TestService {
    policy: LayeredPolicy,
    task: TaskBinding,
    operations: Vec<Operation>,
    delegation: Option<CurrentDelegation>,
    inspect_commit: fn(&mut ServiceObservation),
    entered_commit: usize,
    applied: Vec<OperationBinding>,
    ci_used: u32,
    ci_used_at_reservation: Option<u32>,
    loses_receipt_after: Option<usize>,
    unresolved: bool,
    audit: RefCell<Vec<Audit>>,
}

#[derive(Debug, PartialEq, Eq)]
enum Audit {
    Finding(AuthorizationPhase, AuthorizationCheck, Disposition, String),
    Changed(AuthorizationPhase),
    PolicyChanged(AuthorizationPhase),
}

impl From<AuthorizationAudit<'_>> for Audit {
    fn from(event: AuthorizationAudit<'_>) -> Self {
        match event {
            AuthorizationAudit::Finding {
                phase,
                check,
                finding,
            } => Self::Finding(phase, check, finding.effect, finding.source.clone()),
            AuthorizationAudit::Changed { phase } => Self::Changed(phase),
            AuthorizationAudit::PolicyChanged { phase } => Self::PolicyChanged(phase),
        }
    }
}

impl TestService {
    fn new(policy: LayeredPolicy, mut task: TaskBinding, operations: Vec<Operation>) -> Self {
        task.ceiling
            .extend(operations.iter().map(|operation| Access {
                action: operation.binding.action.clone(),
                target: Scope::Exact(operation.binding.target.clone()),
            }));
        Self {
            policy,
            task,
            operations,
            delegation: None,
            inspect_commit: |_| {},
            entered_commit: 0,
            applied: vec![],
            ci_used: 0,
            ci_used_at_reservation: None,
            loses_receipt_after: None,
            unresolved: false,
            audit: RefCell::default(),
        }
    }

    fn snapshot(&self, request: &str) -> Result<ServiceObservation, DispatchError> {
        if self.unresolved {
            return Err(DispatchError::OutcomeUnknown);
        }
        let mut operations = self.operations.clone();
        for operation in &mut operations {
            if let Some(retry) = &mut operation.evidence.retry {
                retry.used = self.ci_used;
            }
        }
        Ok(ServiceObservation {
            request_version: request.into(),
            policy: self.policy.clone(),
            task: self.task.clone(),
            operations,
            delegation: self.delegation.clone(),
        })
    }
}

struct TestCommit<'a> {
    service: &'a mut TestService,
    observation: ServiceObservation,
}

impl ServiceAdapter for TestService {
    type Request = str;
    type Receipt = usize;
    type Commit<'a> = TestCommit<'a>;

    fn observe(&mut self, request: &str) -> Result<ServiceObservation, DispatchError> {
        self.snapshot(request)
    }

    fn audit_authorization(&self, event: AuthorizationAudit<'_>) {
        self.audit.borrow_mut().push(event.into());
    }

    fn prepare_commit<'a>(&'a mut self, request: &'a str) -> Result<TestCommit<'a>, DispatchError> {
        self.entered_commit += 1;
        let mut observation = self.snapshot(request)?;
        (self.inspect_commit)(&mut observation);
        Ok(TestCommit {
            service: self,
            observation,
        })
    }
}

impl ServiceCommit for TestCommit<'_> {
    type Receipt = usize;

    fn observation(&self) -> &ServiceObservation {
        &self.observation
    }

    fn audit_authorization(&self, event: AuthorizationAudit<'_>) {
        self.service.audit_authorization(event);
    }

    fn execute(self, checks: CommitChecks<'_>) -> Result<usize, DispatchError> {
        let retry_limits = checks.retry_limits();
        // This fixture models one canonical CI job and artifact. The service
        // owns the reservation counter and can see another session's use.
        if let Some(used) = self.service.ci_used_at_reservation.take() {
            self.service.ci_used = used;
        }
        let mut used = self.service.ci_used;
        let retries = self
            .observation
            .operations
            .iter()
            .filter(|operation| operation.binding.action == "retry");
        assert_eq!(retries.clone().count(), retry_limits.len());
        for (operation, limit) in retries.zip(retry_limits) {
            assert_eq!(&operation.binding, limit.binding());
            if used >= limit.max_retries() {
                return Err(DispatchError::Unavailable(
                    "CI retry budget exhausted".into(),
                ));
            }
            used += 1;
        }
        self.service.ci_used = used;
        let count = self.observation.operations.len();
        let completed = self.service.loses_receipt_after.unwrap_or(count);
        self.service.applied.extend(
            self.observation
                .operations
                .into_iter()
                .take(completed)
                .map(|op| op.binding),
        );
        if self.service.loses_receipt_after.is_some() {
            self.service.unresolved = true;
            return Err(DispatchError::OutcomeUnknown);
        }
        Ok(count)
    }
}

fn denied(service: &mut TestService, operation: usize, reason: &str) {
    match dispatch(service, "actual-request") {
        Err(DispatchError::Denied {
            operation: index,
            reason: actual,
        }) => {
            assert_eq!(index, operation);
            assert!(
                actual.contains(reason),
                "{actual:?} did not contain {reason:?}"
            );
        }
        decision => panic!("unexpected dispatch result: {decision:?}"),
    }
    assert!(service.applied.is_empty());
}

fn delegated_service(restrictions: &[&str]) -> (TestService, BoundDelegation) {
    let policy = policy(DELEGATED_SERVICE, restrictions);
    let mut parent = task("manager");
    let retry = retry(&mut parent);
    let mut deploy = operation(
        "deploy",
        "release.environment",
        parent.connections["project-deploy"].clone(),
        "env-42",
    );
    let assignment = parent.assignment();
    parent.ceiling.push(Access {
        action: "delegate".into(),
        target: Scope::Exact(assignment.clone()),
    });
    let worker = TaskBinding {
        session_id: "worker-session".into(),
        principal: "worker-principal".into(),
        role: "worker".into(),
        ceiling: vec![],
        ..parent.clone()
    };
    reviewed(&worker, &mut deploy);
    attest(&mut deploy, &["change-window"]);
    let mut service = TestService::new(policy, worker, vec![deploy, retry]);
    let mut dispatch = operation("delegate", "agent.assignment", github(), &parent.task_id);
    dispatch.binding.target = assignment;
    dispatch.child = Some(DelegationRequest {
        role: service.task.role.clone(),
        scope: parent.scope.clone(),
        workspace: parent.workspace.clone(),
        ceiling: service.task.ceiling.clone(),
        isolated_launch_supported: false,
        native_read_only_supported: false,
    });
    dispatch.evidence.delegation = Some(DelegationApproval {
        authority: parent.authority.clone(),
        task_id: parent.task_id.clone(),
        parent_role: parent.role.clone(),
        parent_session: parent.session_id.clone(),
        role: service.task.role.clone(),
        scope: parent.scope.clone(),
        workspace: parent.workspace.clone(),
        ceiling: service.task.ceiling.clone(),
        current_user_approval: true,
    });
    let mut settings = service.policy.configured_run("worker").unwrap().clone();
    settings.llm_provider = Some("worker-provider".into());
    let run = ConfirmedRun {
        settings,
        isolated_hold: true,
        native_read_only: false,
    };
    let prepared = service
        .policy
        .prepare_delegation(&parent, &dispatch, &run)
        .unwrap();
    service
        .task
        .ancestors
        .clone_from(&prepared.child().ancestors);
    let child = HeldChild {
        held: true,
        parent_session: parent.session_id.clone(),
        task: service.task.clone(),
        run,
    };
    let bound = service
        .policy
        .bind_delegation(prepared, &parent, &dispatch, child.clone())
        .unwrap();
    service.delegation = Some(CurrentDelegation {
        parent,
        dispatch,
        child,
    });
    (service, bound)
}

fn delegation_unavailable(service: &mut TestService, bound: &BoundDelegation, reason: &str) {
    let result = dispatch_delegated(service, "actual-request", bound);
    assert!(
        matches!(&result, Err(DispatchError::Unavailable(message)) if message == reason),
        "{result:?}"
    );
    assert!(service.applied.is_empty());
    assert_eq!(service.ci_used, 0);
}

#[test]
fn delegated_dispatch_requires_current_authority_and_the_retained_binding() {
    let (mut service, bound) = delegated_service(&[]);
    service.task.ancestors.clear();
    assert!(matches!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Unavailable(_))
    ));
    service.task = bound.task().clone();
    let delegation = service.delegation.take().unwrap();
    assert!(matches!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Unavailable(_))
    ));
    delegation_unavailable(
        &mut service,
        &bound,
        "current delegation authority is missing",
    );

    service.delegation = Some(delegation);
    // Change the digest without invalidating the delegated deploy/retry ceiling.
    let original = std::mem::replace(
        &mut service.policy,
        policy(DELEGATED_SERVICE, &["agents: {worker: {deny: [read]}}"]),
    );
    delegation_unavailable(
        &mut service,
        &bound,
        "worker policy, parent or assignment changed after authorization",
    );
    service.policy = policy(DELEGATED_SERVICE, &["agents: {worker: {deny: [deploy]}}"]);
    let current = service.delegation.as_ref().unwrap();
    let mut dispatch = current.dispatch.clone();
    dispatch.child.as_mut().unwrap().isolated_launch_supported = current.child.run.isolated_hold;
    let denial = service
        .policy
        .authorize_with_finding(&current.parent, &dispatch)
        .unwrap_err();
    assert_eq!(denial.source, "layer[1].agents.worker.deny");
    assert_eq!(denial.effect, policy::engine::Effect::Deny);
    delegation_unavailable(&mut service, &bound, "operation is explicitly denied");
    service.policy = original;

    service.task.session_id = "sibling-session".into();
    delegation_unavailable(
        &mut service,
        &bound,
        "service task differs from the held child assignment",
    );
    service.delegation.as_mut().unwrap().child.task = service.task.clone();
    delegation_unavailable(
        &mut service,
        &bound,
        "resumed worker differs from its bound session or assignment",
    );
    assert_eq!(service.entered_commit, 0);
}

#[test]
fn delegated_dispatch_rechecks_live_authority_inside_the_destination_transaction() {
    let (mut service, bound) = delegated_service(&[]);
    let changes: [(fn(&mut ServiceObservation), &str); 8] = [
        (
            |snapshot| {
                snapshot
                    .delegation
                    .as_mut()
                    .unwrap()
                    .dispatch
                    .evidence
                    .delegation
                    .as_mut()
                    .unwrap()
                    .current_user_approval = false;
            },
            "child role, task, parent or scope is not independently authorized",
        ),
        (
            |snapshot| snapshot.delegation = None,
            "current delegation authority is missing",
        ),
        (
            |snapshot| snapshot.delegation.as_mut().unwrap().child.held = false,
            "worker session is not held for assignment verification",
        ),
        (
            |snapshot| snapshot.delegation.as_mut().unwrap().parent.principal = "different".into(),
            "worker policy, parent or assignment changed after authorization",
        ),
        (
            |snapshot| snapshot.delegation.as_mut().unwrap().child.task.role = "manager".into(),
            "service task differs from the held child assignment",
        ),
        (
            |snapshot| {
                snapshot
                    .delegation
                    .as_mut()
                    .unwrap()
                    .child
                    .run
                    .settings
                    .llm_provider = Some("another-provider".into());
            },
            "actual worker run or capabilities differ from the confirmed route",
        ),
        (
            |snapshot| {
                snapshot.policy =
                    policy(DELEGATED_SERVICE, &["agents: {worker: {deny: [deploy]}}"]);
            },
            "operation is explicitly denied",
        ),
        (
            |snapshot| {
                snapshot.policy = policy(DELEGATED_SERVICE, &["agents: {worker: {deny: [read]}}"]);
            },
            "worker policy, parent or assignment changed after authorization",
        ),
    ];
    for (inspect, reason) in changes {
        service.inspect_commit = inspect;
        service.audit.get_mut().clear();
        delegation_unavailable(&mut service, &bound, reason);
    }
    assert!(matches!(
        service.audit.get_mut().as_slice(),
        [
            ..,
            Audit::Finding(
                AuthorizationPhase::Initial,
                AuthorizationCheck::Operation(1),
                Disposition::Allow,
                _
            ),
            Audit::PolicyChanged(AuthorizationPhase::Commit)
        ]
    ));
    service.inspect_commit = |snapshot| snapshot.request_version = "different-payload".into();
    assert_eq!(
        dispatch_delegated(&mut service, "actual-request", &bound),
        Err(DispatchError::Changed)
    );
    assert_eq!(service.entered_commit, changes.len() + 1);
    assert!(service.applied.is_empty());
    assert_eq!(service.ci_used, 0);
}

#[test]
fn delegated_run_drift_never_reports_a_grant_for_the_failed_check() {
    use AuthorizationPhase::{Commit, Initial};
    let mismatch = "confirmed worker run differs from the configured execution settings";
    let (mut service, bound) = delegated_service(&[]);
    service
        .delegation
        .as_mut()
        .unwrap()
        .child
        .run
        .settings
        .model = "other-model".into();
    delegation_unavailable(&mut service, &bound, mismatch);
    assert_eq!(service.entered_commit, 0);
    assert_eq!(service.audit.into_inner(), [Audit::Changed(Initial)]);

    let cases: [(fn(&mut ServiceObservation), &str, Audit); 3] = [
        (
            |snapshot| {
                snapshot
                    .delegation
                    .as_mut()
                    .unwrap()
                    .child
                    .run
                    .settings
                    .model = "other-model".into()
            },
            mismatch,
            Audit::Changed(Commit),
        ),
        (
            |snapshot| {
                let mut base = PolicyLayer::from_yaml(DELEGATED_SERVICE).unwrap();
                let worker = base.agents.get_mut("worker").unwrap();
                worker.run.as_mut().unwrap().model = "other-model".into();
                snapshot.policy = LayeredPolicy::new(base, vec![]).unwrap();
            },
            mismatch,
            Audit::PolicyChanged(Commit),
        ),
        (
            |snapshot| {
                let mut base = PolicyLayer::from_yaml(DELEGATED_SERVICE).unwrap();
                base.agents.get_mut("worker").unwrap().run = None;
                snapshot.policy = LayeredPolicy::new(base, vec![]).unwrap();
            },
            "worker has no configured execution settings",
            Audit::PolicyChanged(Commit),
        ),
    ];
    for (change, reason, expected) in cases {
        let (mut service, bound) = delegated_service(&[]);
        service.inspect_commit = change;
        delegation_unavailable(&mut service, &bound, reason);
        assert_eq!(service.entered_commit, 1);
        let events = service.audit.into_inner();
        assert!(matches!(
            events.as_slice(),
            [Audit::Finding(Initial, AuthorizationCheck::Delegation, Disposition::Allow, source),
             Audit::Finding(Initial, AuthorizationCheck::Operation(0), Disposition::Allow, _),
             Audit::Finding(Initial, AuthorizationCheck::Operation(1), Disposition::Allow, _),
             refusal] if source == "layer[0].agents.manager.can" && refusal == &expected
        ));
    }
}

#[test]
fn delegated_dispatch_enforces_inherited_denials_and_shared_retry_reservations() {
    let (mut service, bound) = delegated_service(&[]);
    service.operations[0]
        .evidence
        .observed_effects
        .insert(Effect::Deletes);
    assert!(matches!(
        dispatch_delegated(&mut service, "actual-request", &bound),
        Err(DispatchError::Denied { operation: 0, reason }) if reason.contains("explicitly denied")
    ));
    assert_eq!(service.entered_commit, 0);
    assert!(service.applied.is_empty());
    assert_eq!(service.ci_used, 0);
    service.operations[0].evidence.observed_effects.clear();

    service.inspect_commit = |snapshot| snapshot.operations[0].evidence.facts = None;
    assert!(matches!(
        dispatch_delegated(&mut service, "actual-request", &bound),
        Err(DispatchError::Denied { operation: 0, reason }) if reason.contains("change-window")
    ));
    assert_eq!(service.entered_commit, 1);
    assert!(service.applied.is_empty());
    assert_eq!(service.ci_used, 0);
    service.inspect_commit = |_| {};

    service.ci_used_at_reservation = Some(1);
    assert_eq!(
        dispatch_delegated(&mut service, "actual-request", &bound),
        Err(DispatchError::Unavailable(
            "CI retry budget exhausted".into()
        ))
    );
    assert!(service.applied.is_empty());

    service.ci_used = 0;
    assert_eq!(
        dispatch_delegated(&mut service, "actual-request", &bound),
        Ok(2)
    );
    assert_eq!(service.ci_used, 1);
    assert!(matches!(
        dispatch_delegated(&mut service, "actual-request", &bound),
        Err(DispatchError::Denied { operation: 1, reason }) if reason.contains("shared operation limit")
    ));
    assert_eq!(
        service.applied,
        service
            .operations
            .iter()
            .map(|operation| operation.binding.clone())
            .collect::<Vec<_>>()
    );
    assert_eq!(service.entered_commit, 3);
}

#[test]
fn delegated_retry_default_keeps_the_tightest_ancestor_limit() {
    let (mut service, bound) = delegated_service(&["agents:
  manager:
    can:
    - {action: delegate, resource: '$task.assignment', role: worker}
    - {action: retry, resource: '$task.build', limit: 0}
"]);
    assert!(matches!(
        dispatch_delegated(&mut service, "actual-request", &bound),
        Err(DispatchError::Denied { operation: 1, reason }) if reason.contains("shared operation limit")
    ));
    assert_eq!(service.entered_commit, 0);
    assert_eq!(service.ci_used, 0);
    assert!(service.applied.is_empty());
}

#[test]
fn dispatch_publishes_the_bound_release_and_returns_the_service_receipt() {
    use AuthorizationPhase::{Commit, Initial};
    let publisher = task("publisher");
    let publish = publish(&publisher);
    let mut service = TestService::new(policy(RELEASE, &[]), publisher, vec![publish.clone()]);

    assert_eq!(dispatch(&mut service, "actual-request"), Ok(1));
    assert_eq!(service.entered_commit, 1);
    assert_eq!(service.applied, vec![publish.binding]);
    assert_eq!(
        service.audit.into_inner(),
        [Initial, Commit].map(|phase| Audit::Finding(
            phase,
            AuthorizationCheck::Operation(0),
            Disposition::Allow,
            "layer[0].agents.publisher.can".into(),
        ))
    );
}

#[test]
fn native_read_only_blocks_even_a_fully_approved_publish() {
    let mut publisher = task("publisher");
    let publish = publish(&publisher);
    publisher.native_read_only = true;
    let mut service = TestService::new(policy(RELEASE, &[]), publisher, vec![publish]);
    denied(&mut service, 0, "native read-only");
    assert_eq!(service.entered_commit, 0);
}

#[test]
fn dispatch_rechecks_release_evidence_and_current_policy_at_commit() {
    let publisher = task("publisher");
    let publish = publish(&publisher);
    let mut service = TestService::new(policy(RELEASE, &[]), publisher, vec![publish]);

    service.inspect_commit = |snapshot| {
        snapshot.operations[0]
            .evidence
            .review
            .as_mut()
            .unwrap()
            .current_independent_approval = false;
    };
    denied(&mut service, 0, "reviewed");
    assert_eq!(
        service.audit.get_mut().pop(),
        Some(Audit::Finding(
            AuthorizationPhase::Commit,
            AuthorizationCheck::Operation(0),
            Disposition::Ask,
            "catalog.requires".into(),
        ))
    );

    service.inspect_commit = |snapshot| {
        snapshot.operations[0]
            .evidence
            .ci
            .as_mut()
            .unwrap()
            .skipped
            .insert("build-and-test".into());
    };
    denied(&mut service, 0, "ci-passed");

    service.inspect_commit = |snapshot| {
        snapshot.policy = policy(RELEASE, &["agents: {publisher: {deny: [publish]}}"]);
    };
    denied(&mut service, 0, "explicitly denied");
    assert_eq!(
        service.audit.get_mut().last(),
        Some(&Audit::Finding(
            AuthorizationPhase::Commit,
            AuthorizationCheck::Operation(0),
            Disposition::Deny,
            "layer[1].agents.publisher.deny".into(),
        ))
    );
    assert_eq!(service.entered_commit, 3);
}

#[test]
fn dispatch_rejects_request_and_assignment_drift_even_before_effects_that_are_still_allowed() {
    let publisher = task("publisher");
    let publish = publish(&publisher);
    let mut service = TestService::new(policy(RELEASE, &[]), publisher, vec![publish]);

    let mutations: [fn(&mut ServiceObservation); 6] = [
        |snapshot| snapshot.request_version = "different-payload".into(),
        |snapshot| snapshot.task.session_id = "different-session".into(),
        |snapshot| snapshot.operations[0].binding.digest = Some(OTHER_SHA.into()),
        |snapshot| {
            snapshot.operations[0]
                .binding
                .source
                .as_mut()
                .unwrap()
                .revision = "different-head".into()
        },
        |snapshot| snapshot.operations.clear(),
        |snapshot| {
            snapshot.operations[0]
                .evidence
                .observed_effects
                .insert(Effect::Deletes);
        },
    ];
    for mutate in mutations {
        service.inspect_commit = mutate;
        service.audit.get_mut().clear();
        assert_eq!(
            dispatch(&mut service, "actual-request"),
            Err(DispatchError::Changed)
        );
        assert!(service.applied.is_empty());
        assert_eq!(service.audit.get_mut().len(), 2);
        assert_eq!(
            service.audit.get_mut()[1],
            Audit::Changed(AuthorizationPhase::Commit)
        );
    }
    service.inspect_commit = |snapshot| {
        snapshot.policy = policy(RELEASE, &["agents: {publisher: {deny: [delete]}}"]);
    };
    assert_eq!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Changed)
    );
    assert!(service.applied.is_empty());
    assert_eq!(
        service.audit.get_mut().last(),
        Some(&Audit::PolicyChanged(AuthorizationPhase::Commit))
    );
}

#[test]
fn dispatch_hands_retry_budget_to_ci_across_sessions_and_withholds_a_concurrent_loser() {
    let mut manager = task("manager");
    let retry = retry(&mut manager);
    let mut service = TestService::new(policy(ZONES, &[]), manager, vec![retry.clone()]);

    service.ci_used_at_reservation = Some(1);
    assert_eq!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Unavailable(
            "CI retry budget exhausted".into()
        ))
    );
    denied(&mut service, 0, "shared operation limit");
    assert_eq!(service.entered_commit, 1);

    service.ci_used = 0;
    assert_eq!(dispatch(&mut service, "actual-request"), Ok(1));
    assert_eq!(service.ci_used, 1);
    service.task.session_id = "next-session".into();
    assert!(matches!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Denied { .. })
    ));
    assert_eq!(service.applied, vec![retry.binding]);
}

#[test]
fn dispatch_withholds_an_entire_batch_when_ci_cannot_reserve_every_retry() {
    let mut manager = task("manager");
    let retry = retry(&mut manager);
    let first = operation(
        "read",
        "release.environment",
        manager.connections["project-deploy"].clone(),
        "env-42",
    );
    let mut service = TestService::new(
        policy(ZONES, &[]),
        manager,
        vec![first, retry.clone(), retry],
    );

    denied(&mut service, 2, "duplicate retry");
    assert!(matches!(
        service.audit.get_mut().as_slice(),
        [_, _, Audit::Finding(AuthorizationPhase::Initial, AuthorizationCheck::Operation(2), Disposition::Deny, source)]
            if source == "dispatch.duplicate_retry"
    ));
    assert_eq!(service.entered_commit, 0);
    assert_eq!(service.ci_used, 0);

    service.operations.truncate(2);
    service.operations[1]
        .evidence
        .retry
        .as_mut()
        .unwrap()
        .atomic_limit_supported = false;
    denied(&mut service, 1, "shared operation limit");
}

#[test]
fn dispatch_leaves_unknown_outcome_with_ci_and_does_not_repeat_it() {
    let mut manager = task("manager");
    let retry = retry(&mut manager);
    let mut service = TestService::new(policy(ZONES, &[]), manager, vec![retry.clone()]);
    service.loses_receipt_after = Some(1);

    for _ in 0..2 {
        assert_eq!(
            dispatch(&mut service, "actual-request"),
            Err(DispatchError::OutcomeUnknown)
        );
    }
    assert_eq!(service.applied, vec![retry.binding]);
    assert_eq!(service.ci_used, 1);
    assert_eq!(service.entered_commit, 1);

    service.unresolved = false;
    assert!(matches!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Denied { .. })
    ));
    assert_eq!(service.applied.len(), 1);
}

#[test]
fn delegated_dispatch_waits_for_destination_reconciliation_after_a_partial_batch() {
    let (mut service, bound) = delegated_service(&[]);
    service.operations.swap(0, 1);
    let retry = service.operations[0].binding.clone();
    let remaining = service.operations[1].binding.clone();
    service.loses_receipt_after = Some(1);

    for _ in 0..2 {
        assert_eq!(
            dispatch_delegated(&mut service, "actual-request", &bound),
            Err(DispatchError::OutcomeUnknown)
        );
    }
    assert_eq!(service.entered_commit, 1);
    assert_eq!(service.applied, vec![retry.clone()]);
    assert_eq!(service.ci_used, 1);

    // The destination reconciled the consumed retry and confirmed the deploy
    // was never applied. Only the outstanding operation needs a new request.
    service.unresolved = false;
    service.loses_receipt_after = None;
    service.operations.remove(0);
    assert_eq!(
        dispatch_delegated(&mut service, "remaining-request", &bound),
        Ok(1)
    );
    assert_eq!(service.applied, vec![retry, remaining]);
    assert_eq!(service.ci_used, 1);
    assert_eq!(service.entered_commit, 2);
}

#[test]
fn dispatch_applies_denials_to_observed_effects_on_a_later_batch_member() {
    let manager = task("manager");
    let first = operation(
        "read",
        "release.environment",
        manager.connections["project-deploy"].clone(),
        "env-42",
    );
    let mut upgrade = operation(
        "upgrade",
        "awb.installation",
        manager.connections["awb-installer"].clone(),
        "host-07/awb",
    );
    attest(&mut upgrade, &["verified-patch", "recovery-ready"]);
    upgrade.evidence.observed_effects.insert(Effect::Deletes);
    let restricted = policy(ZONES, &["agents: {manager: {deny: [{effect: deletes}]}}"]);
    let mut service = TestService::new(restricted, manager, vec![first, upgrade]);

    denied(&mut service, 1, "explicitly denied");
    assert_eq!(service.entered_commit, 0);
    assert!(matches!(
        service.audit.get_mut().as_slice(),
        [
            Audit::Finding(AuthorizationPhase::Initial, AuthorizationCheck::Operation(0), Disposition::Allow, _),
            Audit::Finding(AuthorizationPhase::Initial, AuthorizationCheck::Operation(1), Disposition::Deny, source),
        ] if source == "layer[1].agents.manager.deny"
    ));

    service.policy = policy(ZONES, &[]);
    assert_eq!(dispatch(&mut service, "actual-request"), Ok(2));
    assert_eq!(service.applied[0].action, "read");
    assert_eq!(service.applied[1].action, "upgrade");
}

#[test]
fn dispatch_checks_the_grant_and_deploy_denial_for_an_explicit_rollback() {
    let mut base = PolicyLayer::from_yaml(ZONES).unwrap();
    base.agents
        .get_mut("manager")
        .unwrap()
        .can
        .as_mut()
        .unwrap()
        .push(serde_yaml::from_str("{action: rollback, resource: demo-installation}").unwrap());
    let restriction =
        PolicyLayer::from_yaml("agents: {manager: {deny: [{effect: deploys}]}}").unwrap();
    let manager = task("manager");
    let installer = manager.connections["awb-installer"].clone();
    let mut upgrade = operation(
        "upgrade",
        "awb.installation",
        installer.clone(),
        "host-07/awb",
    );
    attest(&mut upgrade, &["verified-patch", "recovery-ready"]);
    let mut rollback = operation("rollback", "awb.installation", installer, "host-07/awb");
    rollback.binding.digest = Some(SHA.into());

    for operation in [upgrade, rollback.clone()] {
        let mut service = TestService::new(
            LayeredPolicy::new(base.clone(), vec![restriction.clone()]).unwrap(),
            manager.clone(),
            vec![operation],
        );
        denied(&mut service, 0, "explicitly denied");
        assert_eq!(service.entered_commit, 0);
    }

    let mut service = TestService::new(policy(ZONES, &[]), manager, vec![rollback]);
    denied(&mut service, 0, "no effective grant");
    service.policy = LayeredPolicy::new(base, vec![]).unwrap();
    service.operations[0].binding.digest = None;
    assert_eq!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Unavailable(
            "service operation 0 lacks the recorded rollback digest".into()
        ))
    );
    assert_eq!(service.entered_commit, 0);
    service.operations[0].binding.digest = Some(SHA.into());
    assert_eq!(dispatch(&mut service, "actual-request"), Ok(1));
}

#[test]
fn dispatch_checks_downstream_targets_even_when_the_outer_operation_is_allowed() {
    let manager = task("manager");
    let installer = manager.connections["awb-installer"].clone();
    let mut upgrade = operation(
        "upgrade",
        "awb.installation",
        installer.clone(),
        "host-07/awb",
    );
    attest(&mut upgrade, &["verified-patch", "recovery-ready"]);
    let mut rollback = operation("rollback", "awb.installation", installer, "host-07/awb");
    rollback.binding.digest = Some(SHA.into());
    let mut service = TestService::new(policy(ZONES, &[]), manager, vec![upgrade, rollback]);

    denied(&mut service, 1, "no effective grant");
    assert_eq!(service.entered_commit, 0);
}

#[test]
fn dispatch_withholds_unsupported_and_missing_members_before_any_effect() {
    let publisher = task("publisher");
    let first = publish(&publisher);
    let mut second = first.clone();
    second
        .evidence
        .observed_effects
        .insert(Effect::Other("unclassified".into()));
    let mut service = TestService::new(policy(RELEASE, &[]), publisher, vec![first, second]);

    assert!(matches!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Unavailable(_))
    ));
    service.operations.clear();
    assert!(matches!(
        dispatch(&mut service, "actual-request"),
        Err(DispatchError::Unavailable(_))
    ));
    assert_eq!(service.entered_commit, 0);
    assert!(service.applied.is_empty());
}

#[test]
fn dispatch_rejects_native_workspace_and_assignment_operations() {
    let manager = task("manager");
    let mut delegate = operation("delegate", "agent.assignment", github(), "task-1");
    delegate.binding.target = manager.assignment();

    let migration = task("migration");
    let mut write = operation("write", "filesystem.file", github(), "src/file");
    write.binding.target.identity = Identity::Workspace {
        root: migration.workspace.clone(),
        path: migration.workspace.join("src").join("file"),
    };
    for (task, operation) in [(manager, delegate), (migration, write)] {
        let mut service = TestService::new(policy(ZONES, &[]), task, vec![operation]);
        assert!(matches!(
            dispatch(&mut service, "actual-request"),
            Err(DispatchError::Unavailable(_))
        ));
        assert_eq!(service.entered_commit, 0);
        assert!(service.applied.is_empty());
    }
}
