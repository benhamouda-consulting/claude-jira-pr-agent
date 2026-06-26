# Security

This project automates an AI agent that has **write access to source code** and uses **stored credentials**. Run it deliberately and with least privilege.

## What it can do

- Runs the Claude Code CLI headlessly with `--permission-mode bypassPermissions` — the agent can **edit files and run shell commands** inside the cloned repositories without interactive approval.
- **Creates branches, pushes, and opens pull requests** using the stored GitHub (`gh`) credentials.
- Reads and writes **Jira** issues and downloads **attachments** using a stored Jira API token.
- Posts review comments as a separate GitHub account (via a token fetched from `gh`).

## Where secrets live

- `.env` — Jira API token, optional notification token. **Gitignored. Never commit it.**
- Claude credentials are copied into an isolated, **gitignored** `agent-config/` dir so the headless agent never inherits your global Claude settings.
- `config.json`, runtime state (`missions.jsonl`, `reviewer-state.json`, `pr-state.json`), logs, and downloaded attachments are all gitignored.

This repository's history contains **no secrets**; only `*.example` templates with placeholders are tracked.

## Recommendations

- Use **dedicated bot accounts** for the PR author and reviewer, scoped to a **single repository** with the **minimum** permissions needed (push + open PRs). Do not use a personal admin account.
- Use **short-lived / least-privilege** API tokens; rotate them.
- **Never auto-merge.** The pull request is the human review gate — keep a person in the loop before anything lands.
- Run only against repositories you own, on a machine you trust. Treat the cloned repos as the agent's sandbox.
- Review the agent's PRs like any human contributor's before merging.

## Reporting a vulnerability

Please open a private security advisory or contact the maintainer rather than filing a public issue for sensitive reports.
