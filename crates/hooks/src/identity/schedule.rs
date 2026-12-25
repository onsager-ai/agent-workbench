use super::state::Thread;
use super::{block, field, flag, has, parse_timestamp, sha256, Context, Finding, Findings};
use serde_json::{json, Value};
use std::borrow::Cow;

const SCOPE: Finding = (
    "schedule-scope",
    "block",
    Cow::Borrowed("Use a task bound to your current T3 environment, project, and thread."),
);
const LOOP: Finding = (
    "schedule-loop",
    "block",
    Cow::Borrowed("Use a separate Manager turn to schedule or run work."),
);
const DUPLICATE: Finding = (
    "schedule-duplicate",
    "block",
    Cow::Borrowed("An equivalent schedule already exists. Update the existing task by ID."),
);
const OVERLAP: Finding = (
    "schedule-overlap",
    "block",
    Cow::Borrowed("This task already has an unfinished run."),
);

fn pause_only(input: &Value) -> bool {
    input["enabled"] == false
        && field(input, "scheduledTaskId").is_some()
        && input.as_object().is_some_and(|args| {
            args.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "scheduledTaskId" | "enabled" | "environmentId"
                )
            })
        })
}

pub(super) fn schedule(
    ctx: &Context<'_>,
    tool: &str,
    input: &Value,
    findings: &mut Findings,
) -> Option<String> {
    if ctx.read_only() {
        findings.push(super::READ_ONLY);
        return None;
    }
    if tool == "delete_scheduled_task" || (tool == "schedule_task" && pause_only(input)) {
        return None;
    }
    let caller = ctx.caller.get();
    let manager = ctx.manager
        && (ctx.harness != "claude"
            || caller.is_some_and(|row| ctx.registered_claude_manager(row)));
    let remote = matches!(tool, "schedule_task" | "run_scheduled_task_now");
    if !manager || (remote && !caller.is_some_and(Thread::top)) {
        let advisory = if ctx.native_worker || caller.is_some_and(Thread::child) {
            "worker-persistent-automation"
        } else {
            "unknown-automation"
        };
        findings.push((
            advisory,
            "advisory",
            "Persistent automation requires an enrolled Manager.".into(),
        ));
        block(findings, "worker-automation", "Only registered Managers can create, change, enable, or trigger persistent automation.");
        return None;
    }
    if !remote {
        findings.push(("schedule-authority", "advisory", "".into()));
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
            .and_then(|run| {
                if run["scheduledRun"] == 1 {
                    Err(LOOP)
                } else {
                    Ok(None)
                }
            }),
        None => Ok(None),
    };
    match result {
        Ok(key) => {
            if tool == "schedule" {
                findings.push((
                    "schedule",
                    "advisory",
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

fn active(ctx: &Context<'_>, thread: &str, task: Option<&str>) -> Result<Value, ()> {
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
    rows.pop().ok_or(())
}

fn check(
    ctx: &Context<'_>,
    caller: &Thread,
    input: &Value,
    run_now: bool,
    findings: &mut Findings,
) -> Result<Option<String>, Finding> {
    let project = caller.project().ok_or(SCOPE)?;
    let thread = caller.id.as_str();
    if ctx
        .paths
        .ambient
        .as_deref()
        .is_some_and(|ambient| ambient != thread)
        || (!input["environmentId"].is_null()
            && !ctx
                .environment
                .as_deref()
                .is_some_and(|environment| input["environmentId"].as_str() == Some(environment)))
        || (!input["projectId"].is_null() && input["projectId"].as_str() != Some(project))
        || input["bindToCurrentThread"] == false
    {
        return Err(SCOPE);
    }
    let id_key = if run_now { "taskId" } else { "scheduledTaskId" };
    let id = field(input, id_key);
    if (run_now || has(input, id_key)) && id.is_none() {
        return Err(SCOPE);
    }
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
                    requested_cadence.as_ref()?,
                    flag(input, "freshSession"),
                    input["enabled"] != false
                ]))
                .ok()?
            )
        ))
    });
    let db = ctx.db.get().ok_or(SCOPE)?;
    let state = active(ctx, thread, id).map_err(|_| SCOPE)?;
    let task = if let Some(id) = id {
        db.json(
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
        .ok_or(SCOPE)?
    } else {
        Value::Null
    };
    let own = |task: &Value| task["project"] == project && task["thread"] == thread;
    if id.is_some() && !own(&task) {
        return Err(SCOPE);
    }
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
    findings.push(("schedule-authority", "advisory", "".into()));
    let previous = &task["schedule"];
    if previous["type"] == "webhook" || requested["type"] == "webhook" {
        return Err((
            "schedule-scope",
            "block",
            "Manager schedules must be time-based.".into(),
        ));
    }
    if state["scheduledRun"] == 1 {
        return Err(LOOP);
    }
    if run_now
        && (state["overlappingRun"] == 1 || task["pending"] == 1 || task["status"] == "running")
    {
        return Err(OVERLAP);
    }
    if replay {
        return Err(DUPLICATE);
    }
    let enabled = input["enabled"]
        .as_bool()
        .unwrap_or(task.is_null() || task["enabled"] == 1);
    let fresh = input["freshSession"]
        .as_bool()
        .unwrap_or(task["fresh"] == 1);
    let previous_cadence = cadence(previous);
    let effective_cadence = requested_cadence.or_else(|| previous_cadence.clone());
    let changed = task["enabled"] != 1
        || task["promptChanged"] == 1
        || (task["fresh"] == 1) != fresh
        || previous_cadence != effective_cadence;
    if !run_now && enabled && changed && effective_cadence.is_some() {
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
                    if task["enabled"] == 0 {
                        Some("paused")
                    } else {
                        None
                    },
                    Some(if fresh { "1" } else { "0" }),
                ],
                1024,
            )
            .map_err(|_| SCOPE)?;
        if matching
            .iter()
            .any(|task| cadence(&task["schedule"]) == effective_cadence)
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
            findings.push(("schedule", "advisory", "".into()));
        }
    }
    Ok(create_key)
}

fn cadence(value: &Value) -> Option<Value> {
    match value["type"].as_str()? {
        "interval" => Some(json!(["interval", value["everyMs"].as_i64()?.max(60_000)])),
        "once" => Some(json!([
            "once",
            (parse_timestamp(value["runAt"].as_str()?)?.unix_timestamp_nanos() / 1_000_000) as i64
        ])),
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
            let hour = hour.parse::<u8>().ok().filter(|value| *value < 24)?;
            let minute = minute.parse::<u8>().ok().filter(|value| *value < 60)?;
            let mut days = Vec::new();
            if !value["weekdays"].is_null() {
                days = value["weekdays"]
                    .as_array()?
                    .iter()
                    .map(Value::as_u64)
                    .collect::<Option<_>>()?;
                days.sort_unstable();
                days.dedup();
                if days.len() == 7 {
                    days.clear();
                }
            }
            Some(json!(["fixed_time", hour, minute, days]))
        }
        _ => None,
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
