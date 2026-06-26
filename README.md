# jira-pr-agent

Autonomous, local-first **Jira → Pull Request** pipeline built on the [Claude Code](https://www.anthropic.com/claude-code) CLI. Two cooperating daemons turn ready tickets into reviewed PRs:

- **Dev daemon** — polls Jira for assigned, ready tickets, implements each on a branch (with tests), opens a GitHub PR, and addresses reviewer feedback.
- **Reviewer daemon** — reviews those PRs as a *separate* GitHub account: posts concise, line-anchored findings, re-reviews on every push, and blocks until the work is right.

The two form a closed **dev ⇄ review loop** that runs unattended.

```
Jira ticket (status + assignee match)
      │
      ▼
 Dev daemon ── branch ── implement (+tests, reads attachments) ── PR ── request review ──┐
      ▲                                                                                   │
      │  push fixes + resolve threads                                                     ▼
      └──────────────  Reviewer daemon  ◄── REQUEST_CHANGES (inline) / APPROVE ── reviews the PR
                              │
                     (holds approval until a human runs your /verify gate)
```

---

## ⚠️ Security — read this first

This tool gives an AI agent **autonomous write access** to a repository and stores live credentials. Understand the implications before running it:

- The dev agent runs Claude Code with `--permission-mode bypassPermissions` — it can **edit files and run shell commands** in the cloned repo without prompts.
- It **pushes branches and opens PRs** on your behalf using stored GitHub credentials.
- It reads/writes **Jira** and reads **attachments** with a stored Jira API token.
- Tokens live in a local, gitignored `.env`; Claude auth lives in an isolated config dir.

Strong recommendations:
- Use **dedicated bot accounts** (a GitHub "author" account and a separate "reviewer" account) with **least-privilege** access to one repo — not your personal admin account.
- **Never auto-merge.** The PR is the human gate; this tool never merges.
- Run it on a **trusted machine** you control, for **repos you own**.
- Treat the cloned repos as the agent's sandbox; don't point it at anything you can't afford it to modify.

It cannot incur API charges when run on a Claude subscription (no API key is used), but heavy use consumes your plan's usage allowance.

---

## How it works

- **Ticket → PR.** The dev daemon polls Jira for issues matching a JQL (default: a status **and** an assignee). For each, it cuts a branch from your integration branch, runs an isolated Claude Code agent to implement the *whole* ticket end-to-end (reading `CLAUDE.md`, the description, comments, and **attachments**), adds/updates tests, commits, pushes, opens a PR, requests the reviewer, comments the link on Jira, and transitions the ticket.
- **Iterative completion.** If the agent reports the work is only partial, the daemon re-runs it on the same branch (up to `agent.maxPasses`) until it's complete — or ships a clearly-marked **`[PARTIAL]` draft PR** if it can't finish.
- **Expert review.** The reviewer daemon reviews each PR as a separate account using the full changed files (not just the diff): correctness/state-machines, concurrency, security, tests, completeness. It posts **inline comments on the exact lines** and a decisive `APPROVE` / `REQUEST_CHANGES`.
- **Self-correcting loop.** On `REQUEST_CHANGES`, the dev daemon addresses the comments, pushes, and **resolves the conversations**; the reviewer re-reviews the new commit. Bounded by `reviewer.maxRounds`, after which it escalates to a human.
- **`/verify` gate.** Even when the code looks good, the reviewer **holds approval** until a human runs your end-to-end `/verify` step and comments `VERIFY: PASS` on the PR. (Configurable convention; the agent doesn't run app/e2e steps itself.)
- **Notifications.** Optional Telegram (or CallMeBot WhatsApp) pings on PR-created and review-posted.

## Prerequisites

- **Node.js 20+**
- **[Claude Code CLI](https://www.anthropic.com/claude-code)** installed and logged in (`claude login`) — used headlessly. No `ANTHROPIC_API_KEY` required when logged in.
- **[GitHub CLI](https://cli.github.com/) (`gh`)** authenticated as **two** accounts: the PR **author** (active) and the **reviewer** (the daemon fetches its token via `gh auth token --user`). They must be different — GitHub forbids reviewing your own PR.
- **Jira Cloud** API token (id.atlassian.com → Security → API tokens).
- A **local clone** of the target repo for the dev daemon, and a **second clone** for the reviewer daemon (so they never fight over the working tree).

## Setup

```bash
git clone https://github.com/<you>/jira-pr-agent
cd jira-pr-agent
npm install                       # no runtime deps; sets up the project

cp config.example.json config.json   # fill in your values
cp .env.example .env                 # add Jira token + (optional) notification token

# clone the target repo twice
git clone <repo-url> /path/to/your-repo-dev-clone
git clone <repo-url> /path/to/your-repo-review-clone

claude login                      # Claude Code auth (subscription)
gh auth login                     # author account, then add the reviewer account
```

Edit `config.json` (see reference below) and `.env`. Then run.

## Running

```bash
# one ticket, in the foreground (good for a first test)
npm run run-ticket PROJ-123

# the daemons (poll continuously)
npm run daemon       # dev daemon
npm run reviewer     # reviewer daemon
```

**Auto-start at logon (Windows):** `scripts/register-autostart.ps1` installs both daemons as hidden Startup-folder launchers (no admin). `scripts/unregister-autostart.ps1` removes them. Watch live with `Get-Content daemon.log -Wait` / `reviewer.log`.

> **Platform note:** the auto-start scripts are Windows-only. On Linux/macOS, run the daemons under your preferred supervisor (systemd user service, launchd, pm2, or `nohup`). The agents themselves are cross-platform.

## Configuration (`config.json`)

| Key | Meaning |
|-----|---------|
| `jira.baseUrl` / `projectKey` | Your Jira Cloud URL and project key |
| `jira.triggerStatus` / `assignee` | Tickets are picked up only when in this status **and** assigned to this account |
| `jira.afterPrStatus` | Status to move the ticket to once its PR opens (`""` = don't move) |
| `jira.jql` | Optional full JQL override |
| `github.author` / `github.reviewer` | PR author account / requested reviewer (must differ) |
| `repo.owner` / `name` / `path` | Target repo and the dev daemon's clone path |
| `repo.defaultBranch` / `baseBranch` | Production branch / integration branch (PRs target `baseBranch`) |
| `agent.model` / `timeoutMinutes` / `maxPasses` | Model, per-run timeout, max iterative passes per ticket |
| `poll.intervalSeconds` / `maxAttemptsPerTicket` | Dev poll cadence and retry cap |
| `reviewer.account` / `reviewClonePath` | Reviewer GitHub account and its separate clone |
| `reviewer.pollSeconds` / `maxRounds` / `maxFiles` / `model` | Reviewer cadence, max review rounds, max PR size to auto-review, model |
| `notify.enabled` / `provider` / `events` | Notifications on/off, `telegram`/`callmebot`, which events |

Secrets go in `.env` (Jira token, notification token) — never in `config.json`.

## Limitations & notes

- **Windows-first** for auto-start (see platform note). Tested on Windows + Git Bash + nvm4w.
- **Jira-specific** ticket source and **GitHub** PR host; adapting to GitLab/Linear means swapping `src/jira.js` / `src/github.js`.
- Very large tickets may still exceed `maxPasses` — they're shipped as a clearly-marked `[PARTIAL]` draft PR rather than as "done".
- The `/verify` gate is a convention from your repo's `CLAUDE.md`; tune it to your project (or set the reviewer to approve without it).
- This is a personal/community project — review the security section and adapt to your environment.

## License

[MIT](./LICENSE)
