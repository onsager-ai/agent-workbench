use super::{Check, SCHEDULE_SCOPE};

type Rule = (Check, &'static str);

pub struct Scope<'a> {
    pub environment: Option<&'a str>,
    pub project: &'a str,
    pub thread: &'a str,
}

impl Scope<'_> {
    pub fn verify(
        &self,
        ambient: Option<&str>,
        environment: Option<&str>,
        project: Option<&str>,
        bind_to_current_thread: bool,
    ) -> Result<(), Rule> {
        if !bind_to_current_thread
            || ambient.is_some_and(|thread| thread != self.thread)
            || environment.is_some_and(|environment| Some(environment) != self.environment)
            || project.is_some_and(|project| project != self.project)
        {
            Err(SCHEDULE_SCOPE)
        } else {
            Ok(())
        }
    }

    pub fn owns(&self, project: Option<&str>, thread: Option<&str>) -> bool {
        project == Some(self.project) && thread == Some(self.thread)
    }
}

pub struct ActiveRuns {
    pub scheduled_turn: bool,
    pub same_task: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Cadence {
    Interval(i64),
    Once(i64),
    FixedTime {
        hour: u8,
        minute: u8,
        days: Vec<u64>,
    },
}

impl Cadence {
    pub fn interval(milliseconds: i64) -> Self {
        Self::Interval(milliseconds.max(60_000))
    }

    pub fn fixed_time(hour: u8, minute: u8, mut days: Vec<u64>) -> Option<Self> {
        if hour >= 24 || minute >= 60 {
            return None;
        }
        days.sort_unstable();
        days.dedup();
        if days.len() == 7 {
            days.clear();
        }
        Some(Self::FixedTime { hour, minute, days })
    }
}

pub struct Task {
    pub enabled: bool,
    pub fresh: bool,
    pub cadence: Option<Cadence>,
    pub webhook: bool,
    pub prompt_changed: bool,
    pub pending_outcome: bool,
    pub running: bool,
}

pub fn state_rule(
    active: &ActiveRuns,
    task: Option<&Task>,
    requested_webhook: bool,
    run_now: bool,
    replay: bool,
) -> Option<Rule> {
    super::schedule_state_rule(
        requested_webhook || task.is_some_and(|task| task.webhook),
        active.scheduled_turn,
        run_now,
        active.same_task || task.is_some_and(|task| task.pending_outcome || task.running),
        replay,
    )
}

pub struct DuplicateQuery<'a> {
    pub cadence: &'a Cadence,
    pub fresh: bool,
    pub include_earlier_paused: bool,
}

pub fn duplicate_query<'a>(
    task: Option<&'a Task>,
    cadence: Option<&'a Cadence>,
    enabled: Option<bool>,
    fresh: Option<bool>,
    run_now: bool,
) -> Option<DuplicateQuery<'a>> {
    let was_enabled = task.is_some_and(|task| task.enabled);
    if run_now || !enabled.unwrap_or(task.is_none() || was_enabled) {
        return None;
    }
    let previous = task.and_then(|task| task.cadence.as_ref());
    let effective = cadence.or(previous)?;
    let was_fresh = task.is_some_and(|task| task.fresh);
    let fresh = fresh.unwrap_or(was_fresh);
    let changed = !was_enabled
        || task.is_some_and(|task| task.prompt_changed)
        || was_fresh != fresh
        || previous != Some(effective);
    changed.then_some(DuplicateQuery {
        cadence: effective,
        fresh,
        include_earlier_paused: task.is_some_and(|task| !task.enabled),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_scope_requires_matching_evidence() {
        let scope = Scope {
            environment: None,
            project: "project",
            thread: "thread",
        };
        assert_eq!(
            scope.verify(None, Some("env"), None, true),
            Err(SCHEDULE_SCOPE)
        );
        assert_eq!(
            scope.verify(Some("other"), None, None, true),
            Err(SCHEDULE_SCOPE)
        );
        assert_eq!(scope.verify(None, None, None, true), Ok(()));
        assert!(!scope.owns(Some("project"), None));
    }

    #[test]
    fn scheduled_turn_takes_precedence_over_manual_overlap() {
        let mut active = ActiveRuns {
            scheduled_turn: true,
            same_task: true,
        };
        assert_eq!(
            state_rule(&active, None, false, true, false),
            Some(super::super::SCHEDULE_LOOP)
        );
        active.scheduled_turn = false;
        assert_eq!(
            state_rule(&active, None, false, true, false).unwrap().0,
            Check::ScheduleOverlap
        );
        assert_eq!(state_rule(&active, None, false, false, false), None);
    }

    #[test]
    fn equivalent_changes_skip_lookup_until_a_paused_task_is_enabled() {
        let mut task = Task {
            enabled: true,
            fresh: false,
            cadence: Some(Cadence::interval(60_000)),
            webhook: false,
            prompt_changed: false,
            pending_outcome: false,
            running: false,
        };
        let equivalent = Cadence::interval(30_000);
        assert!(duplicate_query(Some(&task), Some(&equivalent), None, None, false).is_none());
        task.enabled = false;
        assert!(duplicate_query(Some(&task), None, None, None, false).is_none());
        let query = duplicate_query(Some(&task), None, Some(true), None, false).unwrap();
        assert_eq!(query.cadence, &equivalent);
        assert!(query.include_earlier_paused);
    }
}
