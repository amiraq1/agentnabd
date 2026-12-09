# Security Policy

## Supported Versions

Security fixes are applied to the active production branch and live deployment:

| Version / Branch | Supported |
| --- | --- |
| `main` (`https://agent.amiraq.org`) | Yes |
| Older feature branches / tags | No |

## Scope

In scope for `amiraq1/agentnabd`:

- Server API endpoints (`/api/chat`, `/api/agent/approve`, `/api/nabd/session`, `/api/nabd/tools`)
- Authentication, session cookies, same-origin checks, and rate limiting
- Server-side tool approval records in the database: single-use atomic consumption (`consumed_at IS NULL`), canonical `args_hash` binding, and `user_id` subject binding
- Agent tool execution boundaries (SSRF protections, DNS IP pinning, workspace path allowlisting, and untrusted tool output framing)
- Client XSS, Markdown sanitization, and HTTP security headers (`vercel.json`)

Out of scope:

- Vulnerabilities in third-party LLM upstream providers outside this repository
- Automated scanning or denial-of-service testing against `https://agent.amiraq.org`

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report suspected vulnerabilities privately through:

1. GitHub Private Vulnerability Reporting / Security Advisories on `https://github.com/amiraq1/agentnabd/security/advisories/new`, or
2. Direct private contact with the repository maintainer (`amiraq1`) if advisories are unavailable.

Include:

- Affected file path, endpoint, or commit hash
- Steps or a minimal proof-of-concept to reproduce the issue safely
- Impact assessment and suggested remediation (if available)

Please allow reasonable time for triage and remediation before any public disclosure.
