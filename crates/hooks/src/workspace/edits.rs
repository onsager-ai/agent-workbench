use super::WorkspaceDenial::{self, MalformedRequest, UnsupportedRequest};
use crate::protocol::{Harness, Request};
use serde_json::{Map, Value};

mod patch;

pub(super) struct Target {
    pub path: String,
    pub action: &'static str,
    pub must_exist: bool,
}

impl Target {
    pub(super) fn write(path: &str, must_exist: bool) -> Self {
        Self {
            path: path.into(),
            action: "write",
            must_exist,
        }
    }

    pub(super) fn delete(path: &str) -> Self {
        Self {
            path: path.into(),
            action: "delete",
            must_exist: true,
        }
    }
}

pub(super) fn targets(
    harness: Harness,
    request: &Request,
    output: &mut Vec<Target>,
) -> Result<(), WorkspaceDenial> {
    let tool = request.tool.as_str();
    if (harness, tool) == (Harness::Codex, "apply_patch") {
        let text = match &request.input {
            Value::String(text) => text.as_str(),
            Value::Object(input) if input.len() == 1 => required_string(input, "command")?,
            _ => return Err(MalformedRequest),
        };
        return patch::targets(text, output);
    }

    let input = request.input.as_object().ok_or(MalformedRequest)?;
    let target = match (harness, tool) {
        (Harness::Claude, "Write") => {
            fields(input, &["file_path", "content"])?;
            required_string(input, "content")?;
            Target::write(required_string(input, "file_path")?, false)
        }
        (Harness::Claude, "Edit") => {
            fields(
                input,
                &["file_path", "old_string", "new_string", "replace_all"],
            )?;
            edit(input)?;
            Target::write(required_string(input, "file_path")?, true)
        }
        (Harness::Claude, "MultiEdit") => {
            fields(input, &["file_path", "edits"])?;
            for value in entries(input, "edits")? {
                let entry = value.as_object().ok_or(MalformedRequest)?;
                fields(entry, &["old_string", "new_string", "replace_all"])?;
                edit(entry)?;
            }
            Target::write(required_string(input, "file_path")?, true)
        }
        (Harness::Claude, "NotebookEdit") => {
            fields(
                input,
                &[
                    "notebook_path",
                    "new_source",
                    "cell_id",
                    "cell_type",
                    "edit_mode",
                ],
            )?;
            required_string(input, "new_source")?;
            if input.get("cell_id").is_some_and(|value| !value.is_string())
                || input
                    .get("cell_type")
                    .is_some_and(|value| !matches!(value.as_str(), Some("code" | "markdown")))
                || input.get("edit_mode").is_some_and(|value| {
                    !matches!(value.as_str(), Some("replace" | "insert" | "delete"))
                })
            {
                return Err(MalformedRequest);
            }
            Target::write(required_string(input, "notebook_path")?, true)
        }
        (Harness::Antigravity, "write_to_file") => {
            fields(
                input,
                &[
                    "TargetFile",
                    "CodeContent",
                    "Overwrite",
                    "EmptyFile",
                    "Description",
                    "Complexity",
                ],
            )?;
            required_string(input, "CodeContent")?;
            optional_bool(input, "Overwrite")?;
            optional_bool(input, "EmptyFile")?;
            Target::write(required_string(input, "TargetFile")?, false)
        }
        (Harness::Antigravity, "replace_file_content") => {
            fields(
                input,
                &[
                    "TargetFile",
                    "TargetContent",
                    "ReplacementContent",
                    "StartLine",
                    "EndLine",
                    "AllowMultiple",
                    "Instruction",
                    "Description",
                    "Complexity",
                ],
            )?;
            replacement(input)?;
            Target::write(required_string(input, "TargetFile")?, true)
        }
        (Harness::Antigravity, "multi_replace_file_content") => {
            fields(
                input,
                &[
                    "TargetFile",
                    "ReplacementChunks",
                    "Instruction",
                    "Description",
                    "Complexity",
                ],
            )?;
            for value in entries(input, "ReplacementChunks")? {
                let entry = value.as_object().ok_or(MalformedRequest)?;
                fields(
                    entry,
                    &[
                        "TargetContent",
                        "ReplacementContent",
                        "StartLine",
                        "EndLine",
                        "AllowMultiple",
                    ],
                )?;
                replacement(entry)?;
            }
            Target::write(required_string(input, "TargetFile")?, true)
        }
        (Harness::Antigravity, "delete_file" | "file_delete") => {
            fields(input, ACP_PATHS)?;
            Target::delete(acp_path(input)?)
        }
        (Harness::Antigravity, "write_file" | "create_file") => {
            if input.keys().any(|key| {
                !ACP_PATHS.contains(&key.as_str())
                    && !["Content", "content"].contains(&key.as_str())
            }) {
                return Err(MalformedRequest);
            }
            one_string(input, &["Content", "content"])?;
            Target::write(acp_path(input)?, false)
        }
        _ => return Err(UnsupportedRequest),
    };
    output.push(target);
    Ok(())
}

const ACP_PATHS: &[&str] = &["Path", "path", "TargetFile", "file_path"];

fn acp_path(input: &Map<String, Value>) -> Result<&str, WorkspaceDenial> {
    one_string(input, ACP_PATHS)
}

fn one_string<'a>(
    input: &'a Map<String, Value>,
    keys: &[&str],
) -> Result<&'a str, WorkspaceDenial> {
    let mut supplied = keys.iter().filter_map(|key| input.get(*key));
    let value = supplied
        .next()
        .and_then(Value::as_str)
        .ok_or(MalformedRequest)?;
    if supplied.next().is_some() {
        return Err(MalformedRequest);
    }
    Ok(value)
}

fn edit(input: &Map<String, Value>) -> Result<(), WorkspaceDenial> {
    required_string(input, "old_string")?;
    required_string(input, "new_string")?;
    optional_bool(input, "replace_all")
}

fn replacement(input: &Map<String, Value>) -> Result<(), WorkspaceDenial> {
    required_string(input, "TargetContent")?;
    required_string(input, "ReplacementContent")?;
    let start = input
        .get("StartLine")
        .and_then(Value::as_u64)
        .ok_or(MalformedRequest)?;
    let end = input
        .get("EndLine")
        .and_then(Value::as_u64)
        .ok_or(MalformedRequest)?;
    if start == 0 || end < start {
        return Err(MalformedRequest);
    }
    optional_bool(input, "AllowMultiple")
}

fn fields(input: &Map<String, Value>, allowed: &[&str]) -> Result<(), WorkspaceDenial> {
    if input.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(MalformedRequest);
    }
    Ok(())
}

fn entries<'a>(input: &'a Map<String, Value>, key: &str) -> Result<&'a [Value], WorkspaceDenial> {
    input
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .filter(|values| !values.is_empty())
        .ok_or(MalformedRequest)
}

fn required_string<'a>(
    input: &'a Map<String, Value>,
    key: &str,
) -> Result<&'a str, WorkspaceDenial> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or(MalformedRequest)
}

fn optional_bool(input: &Map<String, Value>, key: &str) -> Result<(), WorkspaceDenial> {
    if input.get(key).is_some_and(|value| !value.is_boolean()) {
        return Err(MalformedRequest);
    }
    Ok(())
}
