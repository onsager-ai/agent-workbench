//! Shared bounded loading for drafts and pinned policies. Reading does not confer trust.
use schema::PolicyLayer;
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::Path;

const MAX_DRAFT_BYTES: usize = 1024 * 1024;

fn read_layer(path: &Path, remaining: &mut usize) -> Result<PolicyLayer, String> {
    let error = |message: &str| format!("{}: {message}", path.display());
    let too_large = || error("policy inputs exceed the combined 1 MiB limit");
    let metadata = fs::metadata(path).map_err(|err| error(&err.to_string()))?;
    if !metadata.is_file() {
        return Err(error("expected a regular file"));
    }
    if metadata.len() > *remaining as u64 {
        return Err(too_large());
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // If the path changes to a FIFO before open, the read must not hang.
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path).map_err(|err| error(&err.to_string()))?;
    if !file
        .metadata()
        .map_err(|err| error(&err.to_string()))?
        .is_file()
    {
        return Err(error("expected a regular file"));
    }
    let mut bytes = Vec::new();
    file.take(*remaining as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|err| error(&err.to_string()))?;
    if bytes.len() > *remaining {
        return Err(too_large());
    }
    *remaining -= bytes.len();
    let yaml = std::str::from_utf8(&bytes).map_err(|_| error("expected UTF-8 YAML"))?;
    PolicyLayer::from_yaml(yaml).map_err(|err| error(&err))
}

pub fn load_layers(
    path: &Path,
    restriction_paths: &[&str],
) -> Result<(PolicyLayer, Vec<PolicyLayer>), String> {
    let mut remaining = MAX_DRAFT_BYTES;
    let base = read_layer(path, &mut remaining)?;
    let restrictions: Vec<_> = restriction_paths
        .iter()
        .map(|file| read_layer(Path::new(file), &mut remaining))
        .collect::<Result<_, _>>()?;

    Ok((base, restrictions))
}
