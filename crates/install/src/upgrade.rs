//! Host-bound native upgrades with interactive or independently enrolled approval.
#[cfg(target_os = "linux")]
mod artifact;
#[cfg(target_os = "linux")]
pub(crate) mod enrolled;
#[cfg(target_os = "linux")]
mod journal;
#[cfg(target_os = "linux")]
mod plan;

const HELP: &str = "Usage: awb upgrade --npm-prefix PATH --package ARCHIVE --sha256 SHA256
                   --public COMMIT [--manifest PATH] [--previous-package ARCHIVE]
                   [--previous-public COMMIT] [--personal COMMIT] [--previous-personal COMMIT] [--home HOME]
       awb upgrade --recover [--home HOME]
       awb upgrade --rollback [--home HOME]
       awb upgrade --stage-stable | --apply-stable (enrolled system services only)

Use a separate Linux operator terminal and a verified native bootstrap.
Close active agent sessions before reviewing or recovering an upgrade.";

pub(crate) fn run(args: &[String]) -> i32 {
    if args
        .get(1)
        .is_some_and(|arg| matches!(arg.as_str(), "--help" | "-h"))
    {
        println!("{HELP}");
        return 0;
    }
    #[cfg(target_os = "linux")]
    {
        match operator::run(args) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("awb: {error}");
                1
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        eprintln!("awb: operator upgrade requires Linux");
        1
    }
}

#[cfg(target_os = "linux")]
use operator::{digest, hex, Binding, Error, Host, Result};

#[cfg(target_os = "linux")]
const SOURCE: &str = "onsager-ai/agent-workbench";

#[cfg(target_os = "linux")]
const PUBLIC_SKILLS: [&str; 5] = [
    "host-ops",
    "manage-lane",
    "orchestrate-harnesses",
    "prompt-for-decisions",
    "workbench-setup",
];

#[cfg(target_os = "linux")]
mod operator {
    use super::{artifact, enrolled, journal, plan};
    use serde::{Deserialize, Serialize};
    use sha2::{Digest, Sha256};
    use std::collections::BTreeMap;
    use std::env;
    use std::ffi::CStr;
    use std::fmt;
    use std::fs::{self, File};
    use std::io::{self, IsTerminal, Read, Write};
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Path, PathBuf};

    pub(super) type Result<T> = std::result::Result<T, Error>;

    #[derive(Debug)]
    pub(super) enum Error {
        Message(String),
        Io(io::Error),
    }

    impl Error {
        pub(super) fn message(message: impl Into<String>) -> Self {
            Self::Message(message.into())
        }

        pub(super) fn path(message: &str, path: &Path) -> Self {
            Self::message(format!("{message}: {}", path.display()))
        }

        pub(super) fn at(path: &Path, error: io::Error) -> Self {
            Self::message(format!("{}: {error}", path.display()))
        }
    }

    impl fmt::Display for Error {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            match self {
                Self::Message(message) => f.write_str(message),
                Self::Io(error) => fmt::Display::fmt(error, f),
            }
        }
    }

    impl From<io::Error> for Error {
        fn from(error: io::Error) -> Self {
            Self::Io(error)
        }
    }

    impl From<serde_json::Error> for Error {
        fn from(error: serde_json::Error) -> Self {
            Self::message(error.to_string())
        }
    }

    impl From<String> for Error {
        fn from(message: String) -> Self {
            Self::message(message)
        }
    }

    impl From<&str> for Error {
        fn from(message: &str) -> Self {
            Self::message(message)
        }
    }

    pub(super) fn digest(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    pub(super) fn hex(value: &str, len: usize) -> bool {
        value.len() == len
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    }

    #[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
    #[serde(deny_unknown_fields)]
    pub(super) struct Host {
        pub home: PathBuf,
        pub uid: u32,
        pub machine: String,
        pub name: String,
    }

    impl Host {
        pub(super) fn current(home: PathBuf) -> Result<Self> {
            journal::owned_home(&home)?;
            let path = Path::new("/etc/machine-id");
            let info = fs::symlink_metadata(path)?;
            if !info.is_file() || info.uid() != 0 || info.mode() & 0o022 != 0 {
                return Err(Error::path(
                    "host identity must be a protected system file",
                    path,
                ));
            }
            let bytes = journal::read_regular(path, 128)?;
            let id = std::str::from_utf8(&bytes)
                .map_err(|_| Error::path("invalid host identity", path))?
                .trim();
            if !hex(id, 32) || id.bytes().all(|byte| byte == b'0') {
                return Err(Error::path("invalid host identity", path));
            }
            let mut info = std::mem::MaybeUninit::<libc::utsname>::uninit();
            if unsafe { libc::uname(info.as_mut_ptr()) } != 0 {
                return Err(io::Error::last_os_error().into());
            }
            let info = unsafe { info.assume_init() };
            let name = unsafe { CStr::from_ptr(info.nodename.as_ptr()) }
                .to_str()
                .map_err(|_| Error::message("hostname is not UTF-8"))?
                .to_owned();
            Ok(Self {
                home,
                uid: unsafe { libc::getuid() },
                machine: digest(id.as_bytes()),
                name,
            })
        }
    }

    #[derive(Clone, Debug, Deserialize, Serialize)]
    #[serde(deny_unknown_fields)]
    pub(super) struct Binding {
        pub host: Host,
        pub prefix: PathBuf,
        pub prior: String,
        pub version: String,
        pub artifact: String,
        pub package_manifest: String,
        pub previous_artifact: Option<String>,
        pub public: String,
        pub previous_public: Option<String>,
        pub personal: Option<String>,
        pub manifest: Option<String>,
        pub rollback_of: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pub antigravity: Option<crate::workspace::OperatorTargets>,
    }

    impl Binding {
        pub fn can_rollback(&self) -> bool {
            self.rollback_of.is_none()
        }

        pub fn reverse(mut self, approval: String) -> Self {
            std::mem::swap(&mut self.prior, &mut self.version);
            self.rollback_of = Some(approval);
            self
        }
    }

    #[derive(Debug)]
    pub(super) struct Request {
        pub prefix: PathBuf,
        pub package: PathBuf,
        pub sha256: String,
        pub manifest: Option<PathBuf>,
        pub public: String,
        pub previous_package: Option<PathBuf>,
        pub previous_public: Option<String>,
        pub personal: Option<String>,
        pub previous_personal: Option<String>,
        pub legacy_trust: BTreeMap<String, String>,
    }

    enum Operation {
        Apply(Request),
        Recover,
        Rollback,
    }

    fn options(args: &[String]) -> Result<(Option<PathBuf>, Operation)> {
        let mut iter = args.iter().skip(1);
        let mut values = BTreeMap::new();
        let mut operation = None;
        while let Some(flag) = iter.next() {
            match flag.as_str() {
                "--recover" | "--rollback" if operation.is_none() => {
                    operation = Some(if flag == "--recover" {
                        Operation::Recover
                    } else {
                        Operation::Rollback
                    });
                }
                "--home"
                | "--npm-prefix"
                | "--package"
                | "--sha256"
                | "--manifest"
                | "--public"
                | "--personal"
                | "--previous-package"
                | "--previous-public"
                | "--previous-personal" => {
                    let value = iter
                        .next()
                        .filter(|value| !value.is_empty() && !value.starts_with("--"))
                        .ok_or_else(|| {
                            Error::message(format!("{flag} requires exactly one value"))
                        })?;
                    if values.insert(flag.as_str(), value.clone()).is_some() {
                        return Err(Error::message(format!("{flag} can be supplied once")));
                    }
                }
                _ => {
                    return Err(Error::message(format!(
                        "unsupported operator upgrade option {flag:?}; use awb upgrade --help"
                    )))
                }
            }
        }
        let home = values.remove("--home").map(PathBuf::from);
        if let Some(operation) = operation {
            if !values.is_empty() {
                return Err(Error::message("recovery and rollback accept only --home"));
            }
            return Ok((home, operation));
        }
        let prefix = PathBuf::from(
            values
                .remove("--npm-prefix")
                .ok_or("upgrade requires --npm-prefix")?,
        );
        let package = PathBuf::from(
            values
                .remove("--package")
                .ok_or("upgrade requires --package")?,
        );
        let sha256 = values
            .remove("--sha256")
            .ok_or("upgrade requires an independently verified --sha256")?;
        let public = values
            .remove("--public")
            .ok_or("upgrade requires an exact --public commit")?;
        let previous_public = values.remove("--previous-public");
        let personal = values.remove("--personal");
        let previous_personal = values.remove("--previous-personal");
        if !hex(&sha256, 64)
            || std::iter::once(&public)
                .chain(&previous_public)
                .chain(&personal)
                .chain(&previous_personal)
                .any(|pin| !hex(pin, 40))
            || (previous_personal.is_some() && personal.is_none())
        {
            return Err(Error::message("invalid upgrade SHA-256 or Git commit pin"));
        }
        Ok((
            home,
            Operation::Apply(Request {
                prefix,
                package,
                sha256,
                public,
                personal,
                previous_public,
                previous_personal,
                manifest: values.remove("--manifest").map(PathBuf::from),
                previous_package: values.remove("--previous-package").map(PathBuf::from),
                legacy_trust: BTreeMap::new(),
            }),
        ))
    }

    pub(super) fn agent_session() -> bool {
        [
            "CODEX_THREAD_ID",
            "CLAUDECODE",
            "T3CODE_THREAD_ID",
            "COPILOT_AGENT_SESSION_ID",
            "GEMINI_CLI_SESSION_ID",
        ]
        .iter()
        .any(|name| env::var_os(name).is_some_and(|value| !value.is_empty()))
            || env::var("COPILOT_CLI").is_ok_and(|value| value == "1")
    }

    fn operator_terminal() -> Result<File> {
        let refusal = "run the upgrade in a separate interactive operator terminal; unattended upgrade requires an independently enrolled installer";
        if agent_session()
            || !io::stdin().is_terminal()
            || !io::stdout().is_terminal()
            || unsafe { libc::getuid() != libc::geteuid() }
            || unsafe { libc::getgid() != libc::getegid() }
        {
            return Err(Error::message(refusal));
        }
        let terminal = File::open("/dev/tty").map_err(|_| Error::message(refusal))?;
        if unsafe { libc::tcgetpgrp(terminal.as_raw_fd()) != libc::getpgrp() } {
            return Err(Error::message(refusal));
        }
        Ok(terminal)
    }

    fn check_harness_homes(home: &Path) -> Result<()> {
        for (var, relative) in [
            ("CODEX_HOME", ".codex"),
            ("CLAUDE_CONFIG_DIR", ".claude"),
            ("XDG_CONFIG_HOME", ".config"),
            ("XDG_STATE_HOME", ".local/state"),
            ("AGENT_WORKBENCH_STATE_HOME", ".local/state"),
        ] {
            if let Some(value) = env::var_os(var).filter(|value| !value.is_empty()) {
                let path = Path::new(&value);
                let selected = path
                    .strip_prefix("~")
                    .map_or_else(|_| path.to_owned(), |rest| home.join(rest));
                if selected != home.join(relative) {
                    return Err(Error::message(format!(
                        "{var} selects a location outside the supported upgrade layout"
                    )));
                }
            }
        }
        Ok(())
    }

    fn approved(terminal: &File, verb: &str, id: &str) -> Result<()> {
        let expected = format!("{verb} {id}");
        println!("Close active agent sessions and pause other setup changes before continuing.");
        println!("Type {expected} to approve this plan.");
        io::stdout().flush()?;
        let mut reply = Vec::new();
        for byte in terminal.take(96).bytes() {
            let byte = byte?;
            if byte == b'\n' {
                if std::str::from_utf8(&reply).is_ok_and(|line| line.trim() == expected) {
                    return Ok(());
                }
                break;
            }
            reply.push(byte);
        }
        Err(Error::message("operator upgrade declined"))
    }

    pub(super) fn accept_review(
        binding: &Binding,
        entries: &[journal::Entry],
        observations: &plan::Observations,
        approve: impl FnOnce(&str) -> Result<()>,
    ) -> Result<String> {
        let id = digest(&serde_json::to_vec(&(binding, entries, observations))?);
        approve(&id)?;
        Ok(id)
    }

    pub(super) fn describe_change(entry: &journal::Entry) -> Result<String> {
        // Keep both identities in the private approval and rollback record.
        if entry.target == Path::new(crate::migration::KEY) {
            return Ok(format!("{:?} credential change", entry.target));
        }
        Ok(format!(
            "{:?} {} -> {}",
            entry.target,
            serde_json::to_string(&entry.before)?,
            serde_json::to_string(&entry.after)?
        ))
    }

    fn display(binding: &Binding, entries: &[journal::Entry]) -> Result<()> {
        let operation = if binding.can_rollback() {
            "Upgrade"
        } else {
            "Rollback"
        };
        println!(
            "{operation} AWB from {} to {} on {:?} in {:?}",
            binding.prior, binding.version, binding.host.name, binding.host.home
        );
        println!("npm prefix {:?}", binding.host.home.join(&binding.prefix));
        if let Some(request) = &binding.rollback_of {
            println!("Reverse completed upgrade {request} using the verified backups.");
        } else {
            println!("Target archive SHA-256 {}", binding.artifact);
            println!("Package manifest SHA-256 {}", binding.package_manifest);
            println!("Public Skills {}@{}", super::SOURCE, binding.public);
        }
        if let Some(previous) = &binding.previous_public {
            println!("Previous Public Skills {previous}");
        }
        if let Some(personal) = &binding.personal {
            println!("Retain personal skill at {personal}");
        }
        if let Some(previous) = &binding.previous_artifact {
            println!("Previous archive SHA-256 {previous}");
        }
        if let Some(manifest) = &binding.manifest {
            println!("Release manifest SHA-256 {manifest}");
        }
        for entry in entries {
            println!("{}", describe_change(entry)?);
        }
        Ok(())
    }

    enum Authority {
        Terminal(File),
        Service(enrolled::Permit),
    }

    impl Authority {
        fn verify(&self, binding: &Binding) -> Result<()> {
            match self {
                Self::Terminal(_) => Ok(()),
                Self::Service(permit) => permit.verify(binding),
            }
        }
    }

    pub(super) fn run(args: &[String]) -> Result<()> {
        let (home, operation, authority) = if matches!(&args[1..], [flag] if flag == "--apply-stable")
        {
            let permit = enrolled::Permit::load()?;
            let request = permit.request()?;
            (
                Some(permit.home()),
                Operation::Apply(request),
                Authority::Service(permit),
            )
        } else {
            let (home, operation) = options(args)?;
            (home, operation, Authority::Terminal(operator_terminal()?))
        };
        let explicit_home = home.is_some();
        let home = match home {
            Some(home) => home,
            None => crate::default_home()?,
        };
        let host = Host::current(home)?;
        let home = host.home.as_path();
        check_harness_homes(home)?;
        if !journal::present(home, crate::STATE)?
            && !journal::present(home, crate::LEGACY)?
            && !journal::present(home, journal::PENDING)?
        {
            return Err(Error::message(
                "operator upgrade requires an existing applied installation",
            ));
        }
        let scope = crate::Scope {
            home: home.to_owned(),
            workspace: None,
        };
        let config_file = if matches!(&operation, Operation::Apply(_)) {
            let file = crate::settings::user_config_file(home, explicit_home)?;
            crate::migration::preflight(&scope, &file)?;
            Some(file)
        } else {
            None
        };
        let _legacy_upgrade_lock = journal::lock(home)?;
        let _install_lock = crate::acquire_lock(&scope)?;
        if journal::present(home, crate::JOURNAL)? {
            return Err(Error::message(
                "recover the pending native install operation first",
            ));
        }
        if journal::present(home, ".local/state/agent-workbench/upgrade/pending.json")? {
            return Err(Error::message(
                "recover the pending legacy operator upgrade using its matching bootstrap first",
            ));
        }
        let _legacy_install_lock = if journal::present(home, crate::LEGACY)?
            || journal::present(home, journal::PENDING)?
            || matches!(&operation, Operation::Rollback | Operation::Recover)
        {
            Some(journal::lock_legacy_install(home, &host)?)
        } else {
            if journal::present(home, ".local/state/agent-workbench/lock.d")? {
                return Err(Error::message(
                    "the legacy installer is locked; resolve its lock before proceeding",
                ));
            }
            None
        };
        if (matches!(&operation, Operation::Rollback)
            || matches!(&authority, Authority::Service(_)))
            && journal::present(home, journal::PENDING)?
        {
            return Err(Error::message(
                "an upgrade was interrupted; run awb upgrade --recover before continuing",
            ));
        }
        if journal::recover(home, &host)? {
            println!("Restored the previous installation.");
        }
        let work = match &operation {
            Operation::Recover => return Ok(()),
            _ => journal::Work::new(home)?,
        };
        let result = match operation {
            Operation::Recover => unreachable!(),
            Operation::Apply(request) => {
                let target = artifact::load(&request.package, Some(&request.sha256))?;
                let source =
                    artifact::verify_source(&target, &request.public, request.manifest.as_deref())?;
                let bootstrap = env::current_exe()?;
                let search =
                    env::var_os("PATH").ok_or("PATH is unavailable for launcher verification")?;
                let plan = plan::build(
                    &host,
                    config_file.as_deref().expect("upgrade config was selected"),
                    &request,
                    &target,
                    source,
                    &bootstrap,
                    search,
                )?;
                authority.verify(&plan.binding)?;
                let entries = journal::prepare(home, &work, &plan.binding, &plan.outputs)?;
                if entries.is_empty() {
                    plan.verify_inputs(home)?;
                    if let Authority::Service(permit) = &authority {
                        permit.complete()?;
                    }
                    println!("no-op: pinned upgrade already applied");
                    return Ok(());
                }
                if let Authority::Terminal(_) = &authority {
                    display(&plan.binding, &entries)?;
                    for (key, hash) in &plan.approvals {
                        println!("Approve Codex registration {key:?} {hash}");
                    }
                }
                let approval =
                    accept_review(
                        &plan.binding,
                        &entries,
                        &plan.observations,
                        |id| match &authority {
                            Authority::Terminal(terminal) => approved(terminal, "apply", id),
                            Authority::Service(permit) => {
                                permit.verify(&plan.binding)?;
                                println!(
                                    "Enrolled stable upgrade {id} to {} ({})",
                                    plan.binding.version, plan.binding.artifact
                                );
                                Ok(())
                            }
                        },
                    )?;
                let verify = || {
                    authority.verify(&plan.binding)?;
                    if Host::current(home.to_owned())? != host {
                        return Err(Error::message(
                            "upgrade review invalidated by a change to the host identity",
                        ));
                    }
                    plan.verify_inputs(home)
                };
                journal::activate(
                    home,
                    &work,
                    plan.binding.clone(),
                    approval,
                    entries,
                    verify,
                    |entries| {
                        plan.observations.verify_retained(home, entries)?;
                        plan.verify_installed(home)?;
                        plan.probe_installed(home, &work)
                    },
                )
                .map(|()| println!("Upgraded AWB to v{}.", plan.binding.version))
            }
            Operation::Rollback => {
                let Authority::Terminal(terminal) = &authority else {
                    return Err(Error::message("rollback requires an operator terminal"));
                };
                let (binding, entries) = journal::rollback_plan(home, &host, &work)?;
                let observations = plan::rollback_observations(home, &binding)?;
                display(&binding, &entries)?;
                let approval = accept_review(&binding, &entries, &observations, |id| {
                    approved(terminal, "rollback", id)
                })?;
                journal::activate(
                    home,
                    &work,
                    binding,
                    approval,
                    entries,
                    || {
                        if Host::current(home.to_owned())? != host {
                            return Err(Error::message(
                                "rollback review invalidated by a change to the host identity",
                            ));
                        }
                        observations.verify(home)
                    },
                    |entries| observations.verify_retained(home, entries),
                )
                .map(|()| println!("Rolled back the last completed native AWB upgrade."))
            }
        };
        if result.is_err() && matches!(authority, Authority::Service(_)) {
            match journal::recover_service_failure(home, &host, &work) {
                Ok(true) => eprintln!("Restored the prior installation after the failed stable upgrade."),
                Ok(false) => {}
                Err(recovery) => return result.map_err(|error| Error::message(format!(
                    "{error}\nRecovery failed: {recovery}. Keep sessions stopped and retain the journal."
                ))),
            }
        }
        if result.is_err() && journal::present(home, journal::PENDING).unwrap_or(true) {
            return result.map_err(|error| Error::message(format!("{error}\nUpgrade incomplete. Run the verified bootstrap's awb upgrade --recover.")));
        }
        result?;
        if let Authority::Service(permit) = authority {
            permit.complete()?;
        }
        Ok(())
    }
}

#[cfg(all(test, target_os = "linux"))]
#[path = "upgrade/tests.rs"]
mod tests;
