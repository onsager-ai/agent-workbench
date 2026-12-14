---
name: host-ops
description: Follow host resource limits for CPU-heavy local work and inspect or reclaim local disk space.
---

# Host operations

- Before CPU-heavy local work, use `awb ops thermal` and follow the [thermal rules](references/thermal.md) for supported machines.
- When storage is filling up or the user asks about disk space, follow the [disk guidance](references/disk.md) to measure usage and review every path before authorized cleanup, including files Git ignores.
- Carry applicable host and repository resource limits into delegations and resumes.

Temperature checks and gates work without the optional background logger. Enable its persistent user systemd service only with the user's explicit opt-in.

The external findings reflect the scanner's snapshot. Reassessment of the current changes remains unverified. [Published skill assessment](https://skills.sh/onsager-ai/agent-workbench/host-ops/security/snyk)
