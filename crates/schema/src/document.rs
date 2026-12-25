//! Machine-readable schema for authoring draft agent policy layers.

/// Return the bundled Draft 2020-12 authoring schema.
///
/// Cross-layer and catalog validation of a specific policy is performed by the
/// policy compiler.
pub fn agent_schema() -> serde_json::Result<serde_json::Value> {
    serde_json::from_str(include_str!("../awb.schema.json"))
}
