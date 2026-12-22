# Security policy

unbak parses untrusted database backup files, handles encryption keys, and moves data that is often
sensitive (PHI/PII). We take security reports seriously and appreciate coordinated disclosure.

## Reporting a vulnerability

**Please do not open a public issue, discussion or pull request for a security problem.**

Report it privately through [GitHub private vulnerability reporting](https://github.com/gaurav46/unbak/security/advisories/new)
(or open the repository's **Security** tab and choose **Report a vulnerability**; published
advisories appear under [GitHub Security Advisories](https://github.com/gaurav46/unbak/security/advisories)). Include:

- the affected component (crate, endpoint, UI screen) and version or commit;
- a description of the impact, and the steps or a minimal input that reproduces it;
- for decoder issues, a **factory-generated or hand-crafted** input file. **Never send real backups,
  real patient data or real credentials.** If the issue only shows up with real data, describe it and
  we will work with you to build a synthetic reproducer.

## What to expect

| Step | Target |
|---|---|
| Acknowledgement | within 3 business days |
| Initial triage and severity (CVSS) | within 10 business days |
| Fix or mitigation for critical/high issues | as fast as possible, normally within 30 days |
| Public disclosure | coordinated with you, by default 90 days after the report or when a fix ships, whichever comes first |

We credit reporters in the advisory unless you ask us not to. We publish fixes as GitHub Security
Advisories and request CVEs where appropriate.

## Supported versions

unbak is pre-1.0. Security fixes go to `main` and to the latest release only. Once 1.0 ships, this
table will list the supported release lines.

| Version | Supported |
|---|---|
| `main` | yes |
| latest release | yes |
| older releases | no |

## In scope

- **Hostile input:** crashes, panics, hangs, unbounded memory or disk use, or out-of-bounds reads
  caused by a crafted `.bak` file or other source input. Fuzzing crashes count as security issues
  until triaged.
- **Data-protection bypass:** any way to export a column or row that the approved policy excludes,
  defeat de-identification (recover original values, link tokens across keys), or leak sample values
  to a user without the `samples:unmask` permission.
- **Keys and secrets:** exposure of key material, wrapped keys or credentials through logs, errors,
  API responses, process arguments, environment, disk, or the metadata database without the KEK.
- **Auth and access control:** RBAC bypass, privilege escalation, approving your own policy, session
  or CSRF issues, or audit-log tampering that goes undetected.
- **Supply chain:** compromised build or release artifacts, or dependency confusion.

## Out of scope

- Issues that need an attacker who already holds the KEK, admin access to the host, or write access
  to the metadata database (please still tell us if you find a cheap hardening step).
- Re-identification that needs only data a policy explicitly marked `keep` and an approver approved.
  That is a policy decision, not a vulnerability. Weak defaults in rule packs are welcome as normal issues.
- Denial of service through very large but valid inputs, within the documented byte budget.
- Missing security headers on the dev server, or findings from automated scanners without a demonstrated impact.

## Safe harbour

We will not pursue or support legal action against good-faith research that follows this policy:
test only against your own installation, use synthetic data, do not access or keep other people's
data, and give us reasonable time to fix the issue before disclosure.

## Hardening notes for operators

- Keep the KEK (`UNBAK_KEK_FILE`) in a different secret store from the metadata database and its
  backups, with narrow access. Back it up: losing it makes every stored secret unrecoverable.
- Run workers with the provided sandbox profile: read-only root, no inbound ports, and resource limits.
- Give sink credentials only the privileges the docs list (insert into stage tables, a separate commit role).

See [docs/plan/07-security.md](docs/plan/07-security.md) for the full threat model.
