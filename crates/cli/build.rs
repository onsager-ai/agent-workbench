use std::{fs, path::PathBuf};

fn main() {
    let package = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../package.json");
    println!("cargo:rerun-if-changed={}", package.display());
    let file = fs::File::open(package).expect("open package.json for version");
    let metadata: serde_json::Value = serde_json::from_reader(file).expect("parse package.json");
    let version = metadata["version"]
        .as_str()
        .expect("package.json must contain a version string");
    println!("cargo:rustc-env=AWB_PACKAGE_VERSION={version}");
}
