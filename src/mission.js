// Orchestrates one ticket end to end. The server owns git/PR; the agent owns code.
import { readFileSync, appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config.js";
import { getIssue, addComment, transitionIssue, getComments, downloadAttachment } from "./jira.js";
import * as repo from "./gitrepo.js";
import { createPr, addReviewer, findOpenPrByHead } from "./github.js";
import { runAgent } from "./spawn.js";
import { notify } from "./notify.js";

const systemPrompt = readFileSync(join(ROOT, "agent", "system-prompt.md"), "utf8");

// Download all of a ticket's attachments to a temp dir (outside the repo, so they
// never get committed) and return [{name, path, mimeType}] for the mission.
async function prepareAttachments(ticketKey, issue) {
  const dir = join(ROOT, "attachments", ticketKey.replace(/[^\w.-]/g, "_"));
  rmSync(dir, { recursive: true, force: true });
  if (!issue.attachments?.length) return { dir, files: [] };
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (const a of issue.attachments) {
    const safe = a.filename.replace(/[\\/:*?"<>|]/g, "_");
    const dest = join(dir, safe);
    try {
      await downloadAttachment(a.url, dest);
      files.push({ name: a.filename, path: dest, mimeType: a.mimeType });
    } catch (e) {
      console.warn(`  ⚠ couldn't download attachment "${a.filename}": ${e.message}`);
    }
  }
  return { dir, files };
}

function buildMission(issue, comments = [], attachments = []) {
  const commentBlock = comments.length
    ? [
        ``,
        `Team comments / follow-up notes on this ticket (oldest first, NEWEST LAST — treat these as part of the requirements; if the ticket was re-opened, the newest comment usually describes the delta to implement now):`,
        ...comments.map((c) => `- [${c.author}] ${c.text}`),
      ]
    : [];
  const attachmentBlock = attachments.length
    ? [
        ``,
        `Attached reference documents (specs, mockups, data). READ each for requirements using your Read tool. You MAY read these absolute paths even though they are outside the repo — but only READ them; never edit them or any other path outside the working directory:`,
        ...attachments.map((a) => `- ${a.name} (${a.mimeType}) -> ${a.path}`),
      ]
    : [];
  return [
    `Implement the following Jira ticket.`,
    `Repository (edit ONLY here, using relative paths): ${config.repo.path}`,
    ``,
    `Ticket: ${issue.key}`,
    `Type: ${issue.type}`,
    `Title: ${issue.summary}`,
    issue.labels.length ? `Labels: ${issue.labels.join(", ")}` : ``,
    ``,
    `Description / acceptance criteria:`,
    issue.description || "(no description provided)",
    ...commentBlock,
    ...attachmentBlock,
  ]
    .filter((l) => l !== null && l !== undefined)
    .join("\n");
}

function logMission(record) {
  appendFileSync(join(ROOT, "missions.jsonl"), JSON.stringify(record) + "\n");
}

// Mission for passes after the first: continue the partial work already in the tree.
function buildContinuationMission(issue, comments, attachments, missing) {
  return [
    `You are CONTINUING work on this ticket. A previous pass already implemented PART of it, and that partial work is ALREADY in the working tree — build on it; do NOT redo or revert finished parts.`,
    ``,
    `STILL NOT IMPLEMENTED — finish these remaining acceptance criteria now, end to end (frontend AND backend):`,
    missing || "(re-check the ticket and implement anything not yet done)",
    ``,
    `--- Full ticket for reference ---`,
    buildMission(issue, comments, attachments),
  ].join("\n");
}

// Read the agent's self-reported completeness verdict from its final message.
function parseCompleteness(text) {
  const t = text || "";
  if (/IMPLEMENTATION:\s*PARTIAL/i.test(t)) {
    const m = t.match(/NOT IMPLEMENTED:\s*([\s\S]*)$/i);
    const missing = m
      ? m[1].split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("-")).join("\n")
      : "(the agent did not list specifics)";
    return { complete: false, missing };
  }
  return { complete: true, missing: "" };
}

export async function runMission(ticketKey) {
  const started = new Date().toISOString();
  console.log(`\n▶ ${ticketKey}: fetching ticket from Jira…`);
  const issue = await getIssue(ticketKey);
  const comments = await getComments(ticketKey).catch(() => []);
  const { dir: attachDir, files: attachments } = await prepareAttachments(ticketKey, issue).catch(() => ({ dir: null, files: [] }));
  console.log(
    `  "${issue.summary}" [${issue.status}]` +
      `${comments.length ? ` · ${comments.length} comment(s)` : ""}` +
      `${attachments.length ? ` · ${attachments.length} attachment(s)` : ""}`
  );

  const branch = repo.branchName(issue.key, issue.summary);

  // If this ticket already has an open PR, don't create a duplicate. Reviewer
  // feedback on that PR is handled by the review-feedback loop, not a fresh run.
  const existingPr = await findOpenPrByHead(branch).catch(() => null);
  if (existingPr) {
    if (attachDir) rmSync(attachDir, { recursive: true, force: true });
    console.log(`▶ ${ticketKey} already has open PR ${existingPr.url} — skipping new run (reviewer feedback handled on that PR).`);
    logMission({ ticketKey, branch, started, ended: new Date().toISOString(), result: "pr-opened", prUrl: existingPr.url, note: "existing-pr" });
    return { status: "pr-exists", prUrl: existingPr.url };
  }

  console.log(`▶ Preparing clean branch ${branch} on ${config.repo.path}…`);
  await repo.forceClean(); // discard any leftover from an interrupted prior run
  await repo.prepareBranch(branch);

  try {
  const maxPasses = config.agent.maxPasses ?? 1;
  let resultText = "", cost = 0, isError = false, complete = false, missing = "";
  let totalCost = 0, committedAny = false;

  for (let pass = 1; pass <= maxPasses; pass++) {
    const mission = pass === 1
      ? buildMission(issue, comments, attachments)
      : buildContinuationMission(issue, comments, attachments, missing);
    console.log(`▶ Running agent (pass ${pass}/${maxPasses}, model: ${config.agent.model})…`);

    let r;
    try {
      r = await runAgent({ systemPrompt, mission, cwd: config.repo.path });
    } catch (e) {
      // A pass failed (timeout/error). If earlier passes already committed work,
      // salvage it as a partial PR rather than discarding everything.
      if (!committedAny) throw e;
      console.warn(`  ⚠ pass ${pass} failed (${e.message.slice(0, 120)}); shipping committed work as PARTIAL`);
      complete = false;
      break;
    }
    ({ resultText, cost, isError } = r);
    totalCost += cost || 0;

    if (pass === 1 && !committedAny && !(await repo.hasChanges())) {
      // First pass produced nothing: infra/auth failure (retry) or genuine no-op.
      if (attachDir) rmSync(attachDir, { recursive: true, force: true });
      if (isError || !cost) {
        throw new Error(
          `Agent produced no changes and reported a problem (cost $${cost ?? 0}, likely transient auth/network) — will retry. ${(resultText || "").slice(0, 150)}`
        );
      }
      console.log(`✖ No changes — not opening a PR.`);
      await repo.backToBase(branch);
      await addComment(ticketKey, `🤖 Agent ran but made no code changes.\n\n${resultText}`).catch(() => {});
      logMission({ ticketKey, branch, started, ended: new Date().toISOString(), result: "no-changes", cost });
      return { status: "no-changes", message: `Agent produced no changes for ${ticketKey}.` };
    }

    ({ complete, missing } = parseCompleteness(resultText));

    // Checkpoint-commit each pass so multi-pass progress survives a later failure.
    if (await repo.hasChanges()) {
      await repo.commitAll(`feat(${issue.key}): ${issue.summary} (pass ${pass})`);
      committedAny = true;
    }

    if (complete) { console.log(`  ✔ pass ${pass}: COMPLETE`); break; }
    console.log(`  • pass ${pass}: PARTIAL${pass < maxPasses ? ` — continuing (${maxPasses - pass} left)` : " — reached max passes"}`);
  }

  if (attachDir) rmSync(attachDir, { recursive: true, force: true });
  cost = totalCost;

  console.log(`▶ Pushing ${branch}…`);
  await repo.pushBranch(branch);

  const partialBanner = complete
    ? ""
    : `> ⚠️ **PARTIAL IMPLEMENTATION — not all acceptance criteria are done. Do NOT merge as-is.**\n>\n> Still to implement:\n${(missing || "").split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;

  console.log(complete ? `▶ Opening PR & assigning reviewer…` : `▶ Opening DRAFT PR (partial implementation) & assigning reviewer…`);
  const prBody = [
    `${partialBanner}### ${issue.key}: ${issue.summary}`,
    ``,
    `Jira: ${issue.url}`,
    ``,
    `---`,
    resultText || "_(agent returned no summary)_",
    ``,
    `---`,
    `⚠️ **\`/verify\` was NOT run.** This was built autonomously; \`/verify\` drives the running app end-to-end and isn't run in that environment. Per CLAUDE.md, run \`/verify\` on this branch and comment **\`VERIFY: PASS\`** before merge — the reviewer holds approval until then.`,
    ``,
    `🤖 Generated autonomously from the Jira ticket. Author: @${config.github.author}.`,
  ].join("\n");

  const prTitle = `${complete ? "" : "[PARTIAL] "}${issue.key}: ${issue.summary}`;
  const prUrl = await createPr(branch, prTitle, prBody, { draft: !complete });
  await addReviewer(branch, config.github.reviewer).catch((e) =>
    console.warn(`  ⚠ Could not add reviewer "${config.github.reviewer}": ${e.message}`)
  );

  console.log(`▶ Commenting PR link back on Jira…`);
  const jiraComment = complete
    ? `🤖 PR opened: ${prUrl}\nReviewer: @${config.github.reviewer}`
    : `🤖 ⚠️ PARTIAL PR opened (draft — NOT all acceptance criteria done): ${prUrl}\nStill to implement:\n${missing}`;
  await addComment(ticketKey, jiraComment).catch((e) => console.warn(`  ⚠ Could not comment on Jira: ${e.message}`));

  // Only move the ticket forward if the work is actually complete; a partial PR
  // stays put so it's visibly not "in review".
  if (complete && config.jira.afterPrStatus) {
    console.log(`▶ Moving ticket → "${config.jira.afterPrStatus}"…`);
    await transitionIssue(ticketKey, config.jira.afterPrStatus)
      .then(() => console.log(`  ✔ ${ticketKey} moved to "${config.jira.afterPrStatus}"`))
      .catch((e) => console.warn(`  ⚠ Could not move ticket: ${e.message}`));
  } else if (!complete) {
    console.log(`  ⚠ ${ticketKey} left in place (partial implementation) — not moved to "${config.jira.afterPrStatus}".`);
  }

  await notify("pr_created", `📋 New PR for ${issue.key}${complete ? "" : " (⚠️ PARTIAL)"}\n${issue.summary}\nReviewer: @${config.github.reviewer}\n${prUrl}`);

  logMission({ ticketKey, branch, started, ended: new Date().toISOString(), result: "pr-opened", prUrl, cost, complete });
  console.log(`✔ Done: ${prUrl}${complete ? "" : " (PARTIAL)"}`);
  return { status: "pr-opened", prUrl, cost, complete };
  } catch (err) {
    // Timeout or any failure after the branch was created: discard partial work
    // and restore a clean base so the daemon isn't blocked next cycle.
    console.error(`  cleaning up after failure: ${err.message}`);
    await repo.discardAndReset(branch).catch(() => {});
    throw err;
  }
}
