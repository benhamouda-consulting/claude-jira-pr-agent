// Before taking new tickets, the daemon runs this: for each open PR the agent
// authored, if there are new (unhandled) review comments, it checks out the PR
// branch, has the agent address them, and pushes the update to the same PR.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "./config.js";
import { getPrInfo, getPrFeedback, checkoutPr, commentOnPr, resolveReviewThreads } from "./github.js";
import { forceClean, hasChanges, commitAllAndPushCurrent } from "./gitrepo.js";
import { runAgent } from "./spawn.js";
import { loadSeen, saveSeen } from "./prstate.js";
import { loadCreatedPrNumbers } from "./state.js";

const systemPrompt = readFileSync(join(ROOT, "agent", "system-prompt.md"), "utf8");

function ticketFromPr(pr) {
  const m = (pr.title || pr.headRefName || "").match(/([A-Za-z]+-\d+)/);
  return m ? m[1] : pr.headRefName;
}

function buildReviewMission(pr, ticket, fresh) {
  return [
    `You previously opened pull request #${pr.number} ("${pr.title}") for ticket ${ticket}.`,
    `Repository (edit ONLY here, using relative paths): ${config.repo.path}`,
    `Its branch is now checked out. A reviewer left new comments — address ALL of them.`,
    ``,
    `New review comments:`,
    ...fresh.map((f, i) => `${i + 1}. [${f.where}] @${f.author}: ${f.body}`),
    ``,
    `Make the requested changes, add/update unit tests as needed, and keep the build green.`,
  ].join("\n");
}

export async function handleReviewFeedback() {
  // Watch list = the PRs this tool created (from missions.jsonl), regardless of
  // which account authored them; keep the ones still open.
  const created = loadCreatedPrNumbers();
  const prs = [];
  for (const number of created) {
    const info = await getPrInfo(number);
    if (info && info.state === "OPEN") prs.push(info);
  }

  const seen = loadSeen();
  for (const pr of prs) {
    let feedback;
    try {
      feedback = await getPrFeedback(pr.number);
    } catch (e) {
      console.error(`[review] PR #${pr.number}: ${e.message}`);
      continue;
    }
    const fresh = feedback.filter((f) => !seen.has(f.key));
    if (fresh.length === 0) continue;

    const ticket = ticketFromPr(pr);
    console.log(`[review] PR #${pr.number} "${pr.title}" — ${fresh.length} new comment(s), addressing…`);
    try {
      await forceClean(); // discard any leftover before switching to the PR branch
      await checkoutPr(pr.number);
      const { resultText, cost, isError } = await runAgent({
        systemPrompt,
        mission: buildReviewMission(pr, ticket, fresh),
        cwd: config.repo.path,
      });

      if (await hasChanges()) {
        await commitAllAndPushCurrent(`chore(${ticket}): address review feedback`);
        const resolved = await resolveReviewThreads(pr.number).catch(() => 0);
        await commentOnPr(pr.number, `🤖 Addressed the latest review feedback.\n\n${resultText}`.slice(0, 60000));
        console.log(`  ✔ pushed updates to PR #${pr.number} (resolved ${resolved} thread(s))`);
      } else if (isError || !cost) {
        // Infra/auth failure (agent never ran, e.g. a transient 401). Do NOT mark
        // the comments seen — leave them so they're retried next cycle.
        console.error(`  ✖ agent failed on PR #${pr.number} (cost $${cost ?? 0}) — leaving feedback unhandled to retry`);
        continue;
      } else {
        await commentOnPr(pr.number, `🤖 Reviewed the feedback but no code change was needed.\n\n${resultText}`.slice(0, 60000));
        console.log(`  • no changes needed for PR #${pr.number}`);
      }

      // Mark handled only after a successful pass so failures retry next tick.
      fresh.forEach((f) => seen.add(f.key));
      saveSeen(seen);
    } catch (e) {
      console.error(`✖ PR #${pr.number} feedback handling failed: ${e.message}`);
    }
  }
}
