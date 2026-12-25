use std::{fs, path::Path};

// The platform npm package uses this same list.
const PUBLIC_DATA: &str = include_str!("public-skills.txt");

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let package = root.join("package.json");
    println!("cargo:rerun-if-changed={}", package.display());
    let package: serde_json::Value =
        serde_json::from_reader(fs::File::open(package).unwrap()).unwrap();
    let version = package["version"]
        .as_str()
        .expect("package.json contains a version");
    println!("cargo:rustc-env=AWB_PACKAGE_VERSION={version}");

    let skills = root.join("skills");
    let mut data = String::from("pub(crate) const DATA: &[(&str, &[u8])] = &[\n");
    println!("cargo:rerun-if-changed=public-skills.txt");
    for name in PUBLIC_DATA.lines() {
        let path = skills.join(name);
        println!("cargo:rerun-if-changed={}", path.display());
        let metadata = fs::symlink_metadata(&path).expect("read packaged public skill data");
        assert!(
            metadata.is_file(),
            "public skill entry must be a regular file: {name}"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                metadata.permissions().mode() & 0o111,
                0,
                "executable public skill entry: {name}"
            );
        }
        data.push_str(&format!(
            "    ({name:?}, include_bytes!({:?})),\n",
            path.to_str().unwrap()
        ));
    }
    data.push_str("];\n");
    fs::write(
        Path::new(&std::env::var_os("OUT_DIR").unwrap()).join("data.rs"),
        data,
    )
    .unwrap();
}
