# Stable AWB requests on Linux

An enrolled account can run `awb request-upgrade` to queue one update. The request is an empty file. Agents cannot choose a version, executable, download URL, installation directory or trust exception. The host's existing maintenance process decides when to drain sessions. Nothing starts or restarts an agent session.

## One-time enrollment

Use systemd 253 or later with the two example system units in this directory. A system administrator or an independent fleet provisioning service owns enrollment. Use a release that includes these commands. Older installations can use the fully qualified path to an independently installed, verified request CLI.

1. Choose a non-root target account on one host. Assign the verifier a separate, non-login account named `awb-release`. Keep the system units, configuration, verifier executable, maintenance gate and release account outside the agent's write and privilege boundary. An agent with unrestricted sudo can act as administrator. Enforce separation in the runner or host before enrolling it.
2. Provision the paths below. Use real directories with no group or other write bits. Place the verifier at `/usr/local/libexec/agent-workbench/awb` from an independently verified official release. Keep the same default harness homes as the interactive installer.
3. Prepare a verified private snapshot of the existing installation. For the first transition, put the exact previous npm archive at `releases/<sha256>/platform.tgz` under the directory below. Use the original universal archive for a legacy npm launcher. For later transitions keep the verified platform archives by digest. The journal identifies the previously installed release.
4. Write the enrollment record, install the two service templates as system units and [configure the enrollment file for each account](#pass-the-enrollment-file). Replace `UID` in paths and service instance names with the target's **numeric** user ID. Do not expose the enrollment file or system manager privileges to agents.
5. Integrate the apply unit with the host's existing maintenance job. After closing sessions and pausing other setup writers, the host controller holds a root-owned `/run/agent-workbench/drained-UID` marker for the entire run. Have the controller start `awb-apply-stable@UID.service`, inspect the outcome, then remove the marker before resuming work. Keep the maintenance window exclusive. The marker records an external drain decision and cannot detect active sessions itself. Do not start the service from an agent turn.

| Path | Owner and mode |
| --- | --- |
| `/var/lib/agent-workbench`, its `requests` subdirectory, `/etc/agent-workbench`, `/run/agent-workbench` | root, 0755 |
| `/var/lib/agent-workbench/requests/UID` | target account, 0700 |
| `/var/lib/agent-workbench/releases` | release account, 0755 |
| `/etc/agent-workbench/upgrade-UID.json` | root, 0400, a single regular file |
| `/usr/local/libexec/agent-workbench/awb` | root, 0755 |

## Pass the enrollment file

The installer requires systemd to pass the account's enrollment file as read-only descriptor 3. On systemd 259, `OpenFile=` treats `%i` literally. Put the numeric account ID in a root-owned drop-in for each instance.

For UID 1001, create `/etc/systemd/system/awb-apply-stable@1001.service.d/enrollment.conf` with these contents. The empty assignment clears the unresolved entry if you installed the v0.7.0 template.

```ini
[Service]
OpenFile=
OpenFile=/etc/agent-workbench/upgrade-1001.json:awb-enrollment:read-only
```

Reload the system manager and check the effective configuration before starting maintenance.

```sh
systemctl daemon-reload
systemctl show awb-apply-stable@1001.service --property=OpenFile --value
```

Expect exactly one entry, `/etc/agent-workbench/upgrade-1001.json:awb-enrollment:read-only`. Keep the service inactive if the path, descriptor count or access mode differs.

## Enrollment example

Replace `<absolute-home>` with the target account's canonical home directory and set `prefix` to its actual absolute npm prefix. Replace the remaining sample values with the observed host identity, release account ID, previous package digest and installed personal commit. The machine field is the lowercase SHA-256 of the trimmed system machine ID. The name is the kernel hostname. Use JSON `null` for an absent personal skill or a setup with no prior npm archive.

```json
{
  "host": {
    "home": "<absolute-home>",
    "uid": 1001,
    "machine": "<sha256 of the trimmed machine ID>",
    "name": "example-host"
  },
  "publisher_uid": 990,
  "prefix": "<absolute-home>/npm",
  "personal": "<40 lowercase hex characters>",
  "previous_public": "<40 lowercase hex characters>",
  "previous_package": "<64 lowercase hex characters>",
  "legacy_trust": {}
}
```

Use `previous_public` for the verified prior public commit on first enrollment, especially if the skills lock lacks an immutable commit. The service uses the default AWB configuration only. A custom `AWB_HOME` requires a separate operator transition.

Normally leave `legacy_trust` empty. Older AWB installations can own a hook while the operator independently recorded its trust in Codex. Only after reviewing the live registration, handler and existing trusted identity, list the exact full position key and its existing `sha256:…` value in this map. A sample key is `<absolute-home>/.codex/hooks.json:pre_tool_use:5:0`. The full set must match the independently trusted, verified legacy AWB registrations that would be adopted. Missing, extra or changed identities fail closed. Foreign registrations, disabled hooks, ambiguous declarations and additional trust fields cannot be adopted. The installer uses the supplemental receipts only while planning and archives the original state for rollback. Retire this exception after the first successful migration.

## Verification and recovery

The [release service](awb-stage-stable@.service) checks the GitHub stable release, its tag commit and published SHA-256, then the npm latest version and SHA-512 integrity. It verifies the package manifests and compares the native Linux executable byte for byte. GitHub and npm are separate distribution channels for the same publisher. These checks do not protect against compromise of both channels.

The [apply service](awb-apply-stable@.service) runs offline as the target user and rechecks enrollment and the staged release before activation. Normal upgrade checks, locks, backups, the retained personal pin and the post-install probes still apply. Check the unit result, the journaled release and approval ID, both aliases, `awb status --verbose` and the effective `awb workers --cwd PATH` before resuming sessions. A queued request clears on success or a verified no-op. Failed requests stay queued for investigation.

If activation or a post-install probe fails, the service attempts to restore only its own pending transaction while it holds the installation locks. A failed restore, a pre-existing journal or an interruption requires operator review. Keep the host drained and follow the [operator recovery and rollback guide](../../../website/docs/upgrade-rollback.md#operator-upgrade). To revoke enrollment, stop dispatching maintenance, remove the protected enrollment record and disable the host integration. Verify the service is idle before removing its release files.
