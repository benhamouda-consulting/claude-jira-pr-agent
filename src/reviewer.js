// One reviewer cycle: review PRs (as the reviewer account) that need review, re-review when the
// dev daemon pushes new commits, request changes (soft block) or approve, and
// escalate to a human after maxRounds. Read-only — never edits or merges.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config.js";
import { run } from "./exec.js";
import { listReviewRequested, prInfo, submitReview, comment, commitDate, verifyConfirmedAfter } from "./ghreview.js";
import { runAgent } from "./spawn.js";
import { getIssue } from "./jira.js";
import { loadState, saveState } from "./reviewerstate.js";
import { notify } from "./notify.js";

const prUrl = (n) => `https://github.com/${config.repo.owner}/${config.repo.name}/pull/${n}`;
const notifyReview = (pr, label) =>
  notify("review_posted", `👀 PR #${pr.number}: ${label}\n${pr.title}\n${prUrl(pr.number)}`);

const reviewerPrompt = readFileSync(join(ROOT, "agent", "reviewer-system-prompt.md"), "utf8");
const clone = config.reviewer.reviewClonePath;
const base = config.repo.baseBranch || config.repo.defaultBranch;
const maxRounds = config.reviewer.maxRounds ?? 4;
const maxFiles = config.reviewer.maxFiles ?? 80;

// The PR diff, computed locally in the review clone (the PR branch is already
// checked out). Avoids `gh pr diff`'s 406 "diff too large" cap on big PRs.
async function localDiff() {
  await run("git", ["fetch", "origin", base], { cwd: clone }).catch(() => {});
  const { stdout } = await run("git", ["diff", `origin/${base}...HEAD`], { cwd: clone });
  return stdout;
}

// Number of files the PR changes vs the base branch.
async function changedFileCount() {
  await run("git", ["fetch", "origin", base], { cwd: clone }).catch(() => {});
  const { stdout } = await run("git", ["diff", "--name-only", `origin/${base}...HEAD`], { cwd: clone });
  return stdout ? stdout.split(/\r?\n/).filter(Boolean).length : 0;
}

// Per-file change summary (path | +adds -dels) so the agent knows what to read fully.
async function changedFilesStat() {
  const { stdout } = await run("git", ["diff", "--stat", `origin/${base}...HEAD`], { cwd: clone });
  return stdout;
}

const ticketFromPr = (pr) => ((pr.title || pr.headRefName || "").match(/([A-Za-z]+-\d+)/) || [])[1] || null;

async function checkoutPrBranch(headRefName) {
  await run("git", ["fetch", "origin", headRefName], { cwd: clone });
  await run("git", ["checkout", "-B", headRefName, `origin/${headRefName}`], { cwd: clone });
}

// Parse SUMMARY + VERDICT + line-anchored FINDING lines. Pipe-delimited findings
// are robust against code/quotes in the message. Decisive: approve ONLY on an
// explicit APPROVE verdict with zero findings — otherwise request changes (no
// non-blocking "comment" limbo that caused the runaway on #159).
export function parseReview(text) {
  const verdict = text.match(/VERDICT:\s*(APPROVE|REQUEST_CHANGES)/i);
  const sum = text.match(/SUMMARY:\s*(.+)/i);
  const summary = (sum ? sum[1].trim() : "") || "Automated review.";
  const findings = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*FINDING\|\|\|(.+?)\|\|\|(\d+)\|\|\|(.+)$/);
    if (m) findings.push({ path: m[1].trim(), line: Number(m[2]), body: m[3].trim() });
  }
  const approve = !!verdict && verdict[1].toUpperCase() === "APPROVE" && findings.length === 0;
  return { decision: approve ? "approve" : "request_changes", summary, findings };
}

export async function buildMission(pr, ticket) {
  let ticketBlock = "(no linked Jira ticket found)";
  if (ticket) {
    try {
      const i = await getIssue(ticket);
      ticketBlock = `${i.key}: ${i.summary}\n\n${i.description}`;
    } catch { /* ticket read is best-effort */ }
  }
  const diff = await localDiff();
  const stat = await changedFilesStat();
  const CAP = 120000;
  const truncated = diff.length > CAP;
  return [
    `Review pull request #${pr.number}: "${pr.title}".`,
    `Its branch is checked out at the current working directory (use relative paths).`,
    ``,
    `Ticket / acceptance criteria:`,
    ticketBlock,
    ``,
    `Changed files:`,
    stat,
    ``,
    `CRITICAL: Do NOT review from the diff alone — it is an index of what changed and ${truncated ? "is TRUNCATED below" : "may omit surrounding logic"}. READ THE FULL CONTENT of the changed source files (especially services / core logic) and trace control flow end to end: every status/branch of external-API responses, error/catch paths, concurrency and idempotency, and whether all relevant events/cases are handled. Findings hide in code the diff doesn't show.`,
    ``,
    `Diff (overview${truncated ? ", truncated" : ""}):`,
    "```diff",
    diff.slice(0, CAP),
    "```",
  ].join("\n");
}

export async function reviewCycle() {
  const state = loadState();

  // Watch set = PRs with review requested + PRs we're already tracking (still open).
  const watch = new Map();
  try {
    for (const pr of await listReviewRequested()) watch.set(pr.number, pr);
  } catch (e) {
    console.error(`[reviewer] list failed: ${e.message}`);
  }
  let pruned = false;
  for (const num of Object.keys(state)) {
    const n = Number(num);
    if (watch.has(n) || state[n]?.escalated) continue;
    const info = await prInfo(n);
    if (info && info.state === "OPEN") watch.set(n, info);
    else if (info && info.state !== "OPEN") {
      // Merged/closed — stop tracking so we don't re-check it (and 28 others) forever.
      delete state[n];
      pruned = true;
    }
    // info === null (e.g. transient/timeout): leave it; retry next cycle.
  }
  if (pruned) saveState(state);

  if (watch.size === 0) {
    console.log(`[reviewer] nothing to review`);
    return;
  }

  for (const pr of watch.values()) {
    const st = state[pr.number] || { rounds: 0 };
    if (st.escalated) continue;

    // Never review a PR authored by the reviewer account (GitHub forbids it).
    if (pr.author?.login && pr.author.login.toLowerCase() === config.reviewer.account.toLowerCase()) {
      continue;
    }

    // Already code-reviewed this exact commit. Only thing left to do is the cheap
    // (no-agent) re-check of the /verify gate when approval is being held.
    if (st.lastSha === pr.headRefOid) {
      if (st.pendingVerify) {
        try {
          if (await verifyConfirmedAfter(pr.number, st.reviewedCommitDate)) {
            await submitReview(pr.number, "APPROVE", "✅ `/verify` confirmed by a human after the latest commit. Approving.");
            st.pendingVerify = false;
            st.decision = "approve";
            state[pr.number] = st;
            saveState(state);
            await notifyReview(pr, "✅ APPROVED (/verify confirmed)");
            console.log(`  → APPROVE (verify confirmed) PR #${pr.number}`);
          }
        } catch (e) {
          console.error(`✖ verify-gate recheck PR #${pr.number}: ${e.message}`);
        }
      }
      continue;
    }

    const ticket = ticketFromPr(pr);
    console.log(`[reviewer] reviewing PR #${pr.number} @ ${String(pr.headRefOid).slice(0, 7)} (${ticket || "no ticket"})`);
    try {
      await checkoutPrBranch(pr.headRefName);

      // Guard: don't grind the agent on an enormous PR — escalate to a human.
      const files = await changedFileCount();
      if (files > maxFiles) {
        await comment(
          pr.number,
          `⚠️ This PR changes **${files} files** — too large for reliable automated review (limit ${maxFiles}). Pausing automated review; a human should review it.`
        ).catch(() => {});
        st.escalated = true;
        st.lastSha = pr.headRefOid;
        st.decision = "too_large";
        state[pr.number] = st;
        saveState(state);
        await notifyReview(pr, `⚠️ Too large (${files} files) — needs human review`);
        console.log(`  PR #${pr.number} too large (${files} files > ${maxFiles}) — escalated`);
        continue;
      }

      const { resultText } = await runAgent({
        systemPrompt: reviewerPrompt,
        mission: await buildMission(pr, ticket),
        cwd: clone,
        model: config.reviewer.model,
      });
      const { decision, summary, findings } = parseReview(resultText);

      if (decision === "approve") {
        // Code is good — but per CLAUDE.md, hold approval until a human runs /verify.
        const cdate = await commitDate(pr.headRefOid).catch(() => null);
        const verified = await verifyConfirmedAfter(pr.number, cdate).catch(() => false);
        if (verified) {
          await submitReview(pr.number, "APPROVE", summary);
          st.pendingVerify = false;
          st.decision = "approve";
          await notifyReview(pr, "✅ APPROVED");
          console.log(`  → APPROVE`);
        } else {
          const held =
            `${summary}\n\n✅ Code review passed. ⛔ **Holding approval pending manual \`/verify\`.** Per CLAUDE.md, \`/verify\` drives the running app end-to-end and is not run autonomously. Run \`/verify\` on this commit and comment **\`VERIFY: PASS\`** — I'll approve on the next cycle.`;
          await submitReview(pr.number, "COMMENT", held);
          st.pendingVerify = true;
          st.reviewedCommitDate = cdate;
          st.decision = "approve_pending_verify";
          await notifyReview(pr, "⏳ Code OK — approval held pending /verify");
          console.log(`  → COMMENT (approval held pending /verify)`);
        }
      } else {
        // Blocking issues: request changes with the must-fixes anchored inline.
        const res = await submitReview(pr.number, "REQUEST_CHANGES", summary, findings);
        st.pendingVerify = false;
        st.decision = "request_changes";
        await notifyReview(pr, `🔁 Changes requested (${findings.length} item${findings.length === 1 ? "" : "s"})`);
        console.log(`  → REQUEST_CHANGES — ${findings.length} finding(s), ${res.inlined} inline`);
        st.rounds = (st.rounds || 0) + 1;
        if (st.rounds >= maxRounds) {
          await comment(
            pr.number,
            `⚠️ Reviewer reached ${maxRounds} review rounds without convergence. Pausing automated review on this PR — a human should take a look.`
          ).catch(() => {});
          st.escalated = true;
          console.log(`  escalated PR #${pr.number} after ${maxRounds} rounds`);
        }
      }

      st.lastSha = pr.headRefOid;
      state[pr.number] = st;
      saveState(state);
    } catch (e) {
      console.error(`✖ review of PR #${pr.number} failed: ${e.message}`);
    }
  }
}
