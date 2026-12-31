use super::state::Thread;
use super::{field, flag, has, parse_timestamp, sha256, Context, Observation, Observations};
use policy::builtins::{
    self,
    scheduling::{self, ActiveRuns, Cadence, Scope, Task},
    Check, ScheduleAuthority, Scheduler,
};
use policy::compat::Fact;
use serde_json::{json, Value};
use std::borrow::Cow;

const SCOPE: Observation = (
    builtins::SCHEDULE_SCOPE.0,
    Cow::Borrowed(builtins::SCHEDULE_SCOPE.1),
);
const DUPLICATE: Observation = (
    builtins::SCHEDULE_DUPLICATE.0,
    Cow::Borrowed(builtins::SCHEDULE_DUPLICATE.1),
);

fn pause_only(input: &Value) -> bool {
    input["enabled"] == false
        && task_id(input, false).is_ok_and(|id| id.is_some())
        && input.as_object().is_some_and(|args| {
            args.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "scheduledTaskId" | "enabled" | "environmentId"
                )
            })
        })
}

pub(super) fn is_write(harness: &str, tool: &str, input: &Value) -> bool {
    matches!(
        tool,
        "schedule_task"
            | "run_scheduled_task_now"
            | "delete_scheduled_task"
            | "CronCreate"
            | "CronDelete"
            | "ScheduleWakeup"
    ) || (tool == "schedule" && harness == "antigravity")
        || (tool == "Skill" && input["skill"] == "loop")
}

pub(super) fn check_live(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    findings: &mut Observations,
) {
    if findings.iter().any(|(check, _)| check.denies()) {
        return;
    }
    let Some(rules) = super::live_rules(ctx, findings) else {
        return;
    };
    let operation = match tool {
        "run_scheduled_task_now" => Some("run"),
        "delete_scheduled_task" | "CronDelete" => Some("delete"),
        "schedule_task" if pause_only(input) => Some("pause"),
        "schedule_task" => {
            task_id(input, false)
                .ok()
                .map(|id| if id.is_some() { "update" } else { "create" })
        }
        _ => Some("create"),
    };
    let mut facts = super::sender_facts(ctx);
    if let Some(operation) = operation {
        facts.insert("scheduleOperation".into(), Fact::Label(operation.into()));
    }
    if let Some(reason) = rules.denial("schedule.write", &facts) {
        super::signal(findings, Check::ConfiguredRule, reason);
    }
}

pub(super) fn schedule(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    findings: &mut Observations,
) -> Option<String> {
    let caller = ctx.caller.get();
    let scheduler = Scheduler {
        read_only: ctx.read_only(),
        manager: ctx.manager,
        claude: ctx.harness == "claude",
        registered_claude: ctx.harness == "claude"
            && ctx.manager
            && caller.is_some_and(|row| ctx.registered_claude_manager(row)),
        top: caller.is_some_and(Thread::top),
        worker: ctx.native_worker || caller.is_some_and(Thread::child),
    };
    match builtins::schedule_authority(scheduler, tool, pause_only(input)) {
        ScheduleAuthority::ReadOnly => {
            findings.push(super::READ_ONLY);
            return None;
        }
        ScheduleAuthority::Maintenance => {
            if !task_id(input, false).is_ok_and(|id| id.is_some())
                || requested_id(&input["environmentId"]).is_err()
            {
                findings.push(SCOPE);
            }
            return None;
        }
        ScheduleAuthority::Unenrolled(check) => {
            super::signal(findings, check, builtins::SCHEDULE_ENROLLMENT_REASON);
            super::signal(
                findings,
                Check::WorkerAutomation,
                builtins::WORKER_AUTOMATION_REASON,
            );
            return None;
        }
        ScheduleAuthority::CheckState => {}
    }
    let remote = builtins::remote_schedule(tool);
    if !remote {
        findings.push((Check::ScheduleAuthority, "".into()));
    }
    let result = match caller {
        Some(caller) if remote => check(
            ctx,
            caller,
            input,
            tool == "run_scheduled_task_now",
            findings,
        ),
        Some(caller) => active(ctx, &caller.id, None)
            .map_err(|()| SCOPE)
            .and_then(
                |runs| match scheduling::state_rule(&runs, None, false, false, false) {
                    Some((check, reason)) => Err((check, Cow::Borrowed(reason))),
                    None => Ok(None),
                },
            ),
        None => Ok(None),
    };
    match result {
        Ok(key) => {
            if tool == "schedule" {
                findings.push((
                    Check::Schedule,
                    "Use T3 schedule_task for a reliable wakeup.".into(),
                ));
            }
            key
        }
        Err(finding) => {
            findings.push(finding);
            None
        }
    }
}

fn active(ctx: &Context<'_>, thread: &str, task: Option<&str>) -> Result<ActiveRuns, ()> {
    // Compare IDs in SQLite and return only the aggregate signals. The hook
    // never reads scheduled prompts or message content into memory.
    let mut rows = ctx.db.get().ok_or(())?.json(
        "WITH unfinished AS (
             SELECT run_id, status, json_extract(payload_json, '$.userMessageId') AS userMessageId
             FROM orchestration_v2_projection_runs
             WHERE thread_id = ?1 AND status IN ('queued','preparing','starting','running','waiting')
         ), scheduled_messages AS (
             SELECT run.status, message.payload_json FROM unfinished AS run
             JOIN orchestration_v2_projection_messages AS message ON message.message_id = run.userMessageId
             UNION ALL
             SELECT run.status, message.payload_json FROM unfinished AS run
             JOIN orchestration_v2_projection_messages AS message ON message.run_id = run.run_id
         )
         SELECT json_object(
             'scheduledRun', COALESCE(MAX(status IN ('preparing','starting','running')), 0),
             'overlappingRun', COALESCE(MAX(json_extract(payload_json, '$.scheduledTaskId') = ?2), 0))
         FROM scheduled_messages WHERE json_type(payload_json, '$.scheduledTaskId') = 'text'",
        &[Some(thread), task], 1,
    )?;
    let row = rows.pop().ok_or(())?;
    Ok(ActiveRuns {
        scheduled_turn: sql_bool(&row["scheduledRun"]).ok_or(())?,
        same_task: sql_bool(&row["overlappingRun"]).ok_or(())?,
    })
}

fn sql_bool(value: &Value) -> Option<bool> {
    match value.as_i64()? {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

fn requested_id(value: &Value) -> Result<Option<&str>, Observation> {
    if value.is_null() {
        Ok(None)
    } else {
        value
            .as_str()
            .filter(|id| {
                !id.is_empty() && !id.chars().any(|ch| ch.is_whitespace() || ch.is_control())
            })
            .map(Some)
            .ok_or(SCOPE)
    }
}

fn task_id(input: &Value, run_now: bool) -> Result<Option<&str>, Observation> {
    let (key, other) = if run_now {
        ("taskId", "scheduledTaskId")
    } else {
        ("scheduledTaskId", "taskId")
    };
    if !input.is_object() || !input[other].is_null() {
        return Err(SCOPE);
    }
    let id = requested_id(&input[key])?;
    if run_now && id.is_none() {
        return Err(SCOPE);
    }
    Ok(id)
}

fn task_state(row: &Value) -> Result<Task, Observation> {
    Ok(Task {
        enabled: sql_bool(&row["enabled"]).ok_or(SCOPE)?,
        fresh: sql_bool(&row["fresh"]).ok_or(SCOPE)?,
        cadence: cadence(&row["schedule"]),
        webhook: row["schedule"]["type"] == "webhook",
        prompt_changed: sql_bool(&row["promptChanged"]).ok_or(SCOPE)?,
        pending_outcome: sql_bool(&row["pending"]).ok_or(SCOPE)?,
        running: requested_id(&row["status"])? == Some("running"),
    })
}

fn check(
    ctx: &Context<'_>,
    caller: &Thread,
    input: &Value,
    run_now: bool,
    findings: &mut Observations,
) -> Result<Option<String>, Observation> {
    let project = caller.project().ok_or(SCOPE)?;
    let thread = caller.id.as_str();
    let scope = Scope {
        environment: ctx.environment.as_deref(),
        project,
        thread,
    };
    let bind = match &input["bindToCurrentThread"] {
        Value::Null => true,
        Value::Bool(bind) => *bind,
        _ => return Err(SCOPE),
    };
    scope
        .verify(
            ctx.paths.ambient.as_deref(),
            requested_id(&input["environmentId"])?,
            requested_id(&input["projectId"])?,
            bind,
        )
        .map_err(|(check, reason)| (check, Cow::Borrowed(reason)))?;
    let id = task_id(input, run_now)?;
    let prompt = field(input, "prompt");
    let raw_schedule = &input["schedule"];
    let parsed;
    let requested = if let Some(text) = raw_schedule.as_str() {
        parsed = serde_json::from_str(text).map_err(|_| SCOPE)?;
        &parsed
    } else {
        raw_schedule
    };
    let requested_cadence = cadence(requested);
    let create_key = (id.is_none()).then_some(()).and_then(|_| {
        Some(format!(
            "awb-{}",
            sha256(
                &serde_json::to_string(&json!([
                    thread,
                    project,
                    prompt?,
                    cadence_key(requested_cadence.as_ref()?),
                    flag(input, "freshSession"),
                    input["enabled"] != false
                ]))
                .ok()?
            )
        ))
    });
    let db = ctx.db.get().ok_or(SCOPE)?;
    let state = active(ctx, thread, id).map_err(|_| SCOPE)?;
    let own = |row: &Value| scope.owns(row["project"].as_str(), row["thread"].as_str());
    let task = if let Some(id) = id {
        let row = db
            .json(
                "SELECT json_object('project', project_id, 'thread', thread_id,
               'schedule', json(CASE json_extract(schedule_json, '$.type') WHEN 'webhook'
                  THEN '{\"type\":\"webhook\"}' ELSE schedule_json END),
               'enabled', enabled, 'fresh', thread_mode = 'fresh_session',
               'status', last_run_status, 'pending', pending_outcome_message_id IS NOT NULL,
               'promptChanged', prompt IS NOT COALESCE(?2, prompt))
             FROM scheduled_tasks WHERE task_id = ?1",
                &[Some(id), prompt],
                1,
            )
            .map_err(|_| SCOPE)?
            .pop()
            .ok_or(SCOPE)?;
        if !own(&row) {
            return Err(SCOPE);
        }
        Some(task_state(&row)?)
    } else {
        None
    };
    let replay = if let Some(key) = &create_key {
        let suffix = format!(":schedule-task:{key}");
        let replays = db
            .json(
                "SELECT json_object('project', project_id, 'thread', thread_id)
             FROM scheduled_tasks WHERE task_id GLOB 'scheduled-task:command:mcp:*:schedule-task:*'
               AND substr(task_id, -length(?1)) = ?1 LIMIT 2",
                &[Some(&suffix)],
                2,
            )
            .map_err(|_| SCOPE)?;
        if replays.iter().any(|task| !own(task)) {
            return Err(SCOPE);
        }
        !replays.is_empty()
    } else {
        false
    };
    findings.push((Check::ScheduleAuthority, "".into()));
    if let Some((check, reason)) = scheduling::state_rule(
        &state,
        task.as_ref(),
        requested["type"] == "webhook",
        run_now,
        replay,
    ) {
        return Err((check, Cow::Borrowed(reason)));
    }
    if let Some(query) = scheduling::duplicate_query(
        task.as_ref(),
        requested_cadence.as_ref(),
        input["enabled"].as_bool(),
        input["freshSession"].as_bool(),
        run_now,
    ) {
        let matching = db
            .json(
                "SELECT json_object('id', task_id, 'enabled', enabled,
               'fresh', thread_mode = 'fresh_session', 'schedule',
               json(CASE json_extract(schedule_json, '$.type') WHEN 'webhook'
                 THEN '{\"type\":\"webhook\"}' ELSE schedule_json END))
             FROM scheduled_tasks WHERE project_id = ?1 AND thread_id = ?2 AND task_id IS NOT ?3
               AND prompt = COALESCE(?4, (SELECT prompt FROM scheduled_tasks WHERE task_id = ?3))
               AND (enabled = 1 OR (?5 = 'paused' AND task_id < ?3))
               AND (thread_mode = 'fresh_session') = CAST(?6 AS INTEGER)",
                &[
                    Some(project),
                    Some(thread),
                    id,
                    prompt,
                    if query.include_earlier_paused {
                        Some("paused")
                    } else {
                        None
                    },
                    Some(if query.fresh { "1" } else { "0" }),
                ],
                1024,
            )
            .map_err(|_| SCOPE)?;
        if matching
            .iter()
            .any(|task| cadence(&task["schedule"]).as_ref() == Some(query.cadence))
        {
            return Err(DUPLICATE);
        }
    }
    let preferences = ctx.policy()["schedules"].as_array();
    let preferred = preferences.into_iter().flatten().find(|row| {
        row["thread"] == thread
            && id.map_or_else(
                || field(input, "title").is_some_and(|title| row["name"] == title),
                |id| row["task_id"] == id,
            )
    });
    if let Some(preference) = preferred {
        if (has(input, "schedule") && &preference["schedule"] != raw_schedule)
            || (has(input, "freshSession")
                && input["freshSession"].as_bool() != Some(flag(preference, "fresh_session")))
        {
            findings.push((Check::Schedule, "".into()));
        }
    }
    Ok(create_key)
}

fn cadence(value: &Value) -> Option<Cadence> {
    match value["type"].as_str()? {
        "interval" => Some(Cadence::interval(value["everyMs"].as_i64()?)),
        "once" => Some(Cadence::Once(
            (parse_timestamp(value["runAt"].as_str()?)?.unix_timestamp_nanos() / 1_000_000) as i64,
        )),
        "fixed_time" => {
            let (hour, minute) = field(value, "timeOfDay")?.split_once(':')?;
            if !(1..=2).contains(&hour.len())
                || minute.len() != 2
                || !hour
                    .bytes()
                    .chain(minute.bytes())
                    .all(|byte| byte.is_ascii_digit())
            {
                return None;
            }
            let days = if value["weekdays"].is_null() {
                Vec::new()
            } else {
                value["weekdays"]
                    .as_array()?
                    .iter()
                    .map(Value::as_u64)
                    .collect::<Option<_>>()?
            };
            Cadence::fixed_time(hour.parse().ok()?, minute.parse().ok()?, days)
        }
        _ => None,
    }
}

fn cadence_key(cadence: &Cadence) -> Value {
    match cadence {
        Cadence::Interval(milliseconds) => json!(["interval", milliseconds]),
        Cadence::Once(milliseconds) => json!(["once", milliseconds]),
        Cadence::FixedTime { hour, minute, days } => {
            json!(["fixed_time", hour, minute, days])
        }
    }
}

pub(super) fn active_background(ctx: &Context<'_>) -> Option<bool> {
    let caller = ctx.caller.get()?;
    let db = ctx.db.get()?;
    let mut rows = db.query(
        "SELECT EXISTS (
           SELECT 1 FROM orchestration_v2_projection_subagents AS task
           WHERE task.thread_id = caller.thread_id AND task.origin = 'app_owned'
             AND json_extract(task.payload_json, '$.completionWake') = 'always'
             AND (task.status IN ('pending','starting','running','waiting')
               OR json_extract(task.payload_json, '$.completionDelivery.state') = 'pending'
               OR (json_extract(task.payload_json, '$.completionDelivery.state') = 'claimed'
                 AND EXISTS (
                   SELECT 1 FROM orchestration_v2_projection_runs AS owner
                   WHERE owner.run_id = task.run_id
                     AND json_extract(owner.payload_json, '$.delegatedCompletion.disposition') = 'open'
                     AND EXISTS (
                       SELECT 1 FROM json_each(owner.payload_json, '$.delegatedCompletion.delivery.taskIds')
                       WHERE value = task.subagent_id)
                     AND NOT EXISTS (
                       SELECT 1 FROM orchestration_v2_projection_messages AS message
                       JOIN orchestration_v2_projection_runs AS wake ON wake.run_id = message.run_id
                       WHERE message.message_id = json_extract(owner.payload_json, '$.delegatedCompletion.delivery.messageId')
                         AND wake.thread_id = task.thread_id AND wake.status = 'running'
                         AND json_extract(wake.payload_json, '$.userMessageId') = message.message_id
                     )
                 )
               )
             )
         ) OR EXISTS (
           SELECT 1 FROM json_each(caller.payload_json, '$.pullRequests') AS link
           WHERE json_type(link.value, '$.watch') = 'object'
             AND json_extract(link.value, '$.source') IS NOT 'stack-dismissed'
             AND json_extract(link.value, '$.snapshot.state') IS NOT 'merged'
             AND json_extract(link.value, '$.snapshot.state') IS NOT 'closed'
         ) FROM orchestration_v2_projection_threads AS caller WHERE caller.thread_id = ?1",
        &[Some(caller.id.as_str())], 1,
    ).ok()?;
    match rows.pop()?.as_str() {
        "0" => Some(false),
        "1" => Some(true),
        _ => None,
    }
}
