//! Synthetic one-shot consumer for integration fixtures.

use std::io::{self, Write};

use cli::{ManagedConsumer, Publication};
use policy::{Observation, Sources};
use serde::Deserialize;
use time::OffsetDateTime;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    scope: String,
    role: String,
    sources: Sources,
    publication: Publication,
    observations: Box<serde_json::value::RawValue>,
    #[serde(default)]
    denied: Vec<String>,
    #[serde(with = "time::serde::rfc3339")]
    now: OffsetDateTime,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // The fixture supplies the trusted context and authenticated data in one document.
    let input: Input =
        serde_json::from_reader(io::stdin().lock()).map_err(|_| "invalid fixture input")?;
    input
        .publication
        .policy
        .check_visibility(&input.role, &input.denied)?;
    let items: Vec<Observation> =
        serde_json::from_str(input.observations.get()).map_err(|_| "invalid observations")?;
    let mut consumer = ManagedConsumer::new(input.scope, input.role, input.sources);
    let doc = input.publication;
    let applied = consumer.load_authenticated(&doc, input.now, &items, &input.denied)?;

    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &applied)?;
    writeln!(stdout)?;
    Ok(())
}
