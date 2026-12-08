# Security Policy

## Supported versions

Security fixes go into the latest release only.

| Version | Supported |
| ------- | --------- |
| 2.1.x   | Yes       |
| < 2.1   | No        |

## Reporting a vulnerability

Please do not open a public issue for a security problem.

- Use GitHub's private reporting: open the **Security** tab of this repository and choose **Report a vulnerability**.
- If that option is not available, email **sanketms.0408@gmail.com** with the subject "Security: Unknown AI".

Include what you found, the steps to reproduce it, the version, and your Windows version. This is a personal project maintained by one person, so there is no guaranteed response time, but every report is read.

## What is in scope

Unknown AI runs on your own machine and can control your desktop, so these areas matter most:

- **Provider API keys.** They are kept in the backend (encrypted with Windows DPAPI under the current user) and must never reach renderer pages, logs or the repository.
- **High-risk desktop actions.** They require explicit, HMAC-bound user confirmation (`permissions/`). A way to run one without confirmation is a vulnerability.
- **Untrusted input.** On-screen text, documents and web fetches are treated as untrusted, and outbound fetches go through `safeFetch` with private-IP (SSRF) guards. A bypass of either is a vulnerability.
- **The emergency stop** (`Ctrl+Alt+Shift+S`) should always abort active tasks.

Reports about the third-party AI providers themselves (Ollama, Gemini, Groq and others) belong to those providers.
