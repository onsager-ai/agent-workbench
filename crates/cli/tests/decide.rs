#[path = "../src/decide.rs"]
mod decide;
use decide::{validate_endpoint, validate_items};
use serde_json::json;

#[test]
fn explicit_home_selects_config_even_when_awb_home_is_set() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let selected = tempfile::tempdir().unwrap();
    let home = std::path::absolute(selected.path()).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_awb"))
        .arg("--home")
        .arg(selected.path())
        .arg("decide")
        .env("AWB_HOME", "relative-path-would-be-invalid")
        .env_remove("HOME")
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(br#"{"state":"open","question":"review?"}"#)
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(
        error.contains(&format!(
            "{}: configure decide.endpoint and decide.model",
            home.join(".awb").join("config.yml").display()
        )),
        "{error}"
    );
}

#[test]
fn validates_decision_input_and_defaults() {
    let items = validate_items(json!({"state":"s","question":"q"})).unwrap();
    assert_eq!(
        items[0].options,
        vec!["prune", "ignore", "reply", "prioritize"]
    );
    assert!(validate_items(json!([])).is_err());
    assert!(validate_items(json!({"state":1,"question":"q"})).is_err());
    assert!(validate_items(json!({"state":"s","question":"q","options":["a","a"]})).is_err());
    assert!(validate_items(json!({"state":"s","question":"q","options":[""]})).is_err());
}

#[test]
fn endpoint_rejects_credentials_query_and_non_http_schemes() {
    assert!(validate_endpoint("https://example.test/v1").is_ok());
    for endpoint in [
        "relative",
        "file:///tmp/x",
        "https://user:pass@example.test",
        "https://example.test/?token=x",
        "https://example.test/#fragment",
    ] {
        assert!(validate_endpoint(endpoint).is_err(), "accepted {endpoint}");
    }
}
