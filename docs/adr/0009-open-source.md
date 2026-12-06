# ADR 0009 · unbak is open source

- Status: accepted (2026-12-06)

## Decision
- Licence: Apache-2.0 (ADR 0007 covers clean-room rules). Contributions use a DCO sign-off.
- **Nothing internal in the repo:** no company or customer names, internal system names, hostnames,
  real backups, real schemas or real data, in code, docs, tests, fixtures, commit messages or PRs.
  All test data comes from the public backup factory.
- **Host-specific integrations** (for example an adapter for an internal analytics platform) live in
  separate, private repositories and use the public embedding API.
- Community files: README, CONTRIBUTING (including a connector guide), SECURITY.md (private
  disclosure), CODE_OF_CONDUCT, issue and PR templates, CODEOWNERS for the security-critical crates.
- No telemetry by default. Anything added later is opt-in and documented.
- Releases: signed binaries and images, a Helm chart, crates.io crates, and a changelog with semver.

## Consequences
- Private performance measurements on real backups are published as aggregate numbers only.
- CI for fork PRs runs without secrets. Credentialed scale tests are maintainer-triggered.
- Before the repo goes public, its history is checked for internal context. Squash or start a fresh history if needed.
