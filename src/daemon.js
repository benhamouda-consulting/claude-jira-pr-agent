// Polling daemon: finds matching Jira tickets and processes them one by one.
// Start manually with `npm run daemon`, or via the Windows logon task (see README).
import { writeSync } from "node:fs";
import { config } from "./config.js";
import { searchIssues } from "./jira.js";
import { runMission } from "./mission.js";
import { handleReviewFeedback } from "./review.js";
import { loadLastProcessed } from "./state.js";

// Write logs synchronously so they flush to the redirected log file per line.
function flushLog(fd, args) {
  const line = args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n";
  try { writeSync(fd, line); } catch {}
}
console.log = (...a) => flushLog(1, a);
console.error = (...a) => flushLog(2, a);

const intervalMs = (config.poll?.intervalSeconds ?? 180) * 1000;
const maxAttempts = config.poll?.maxAttemptsPerTicket ?? 2;

function jql() {
  if (config.jira.jql) return config.jira.jql;
  // Only tickets that are BOTH in the trigger status AND assigned to the bot.
  const a = (config.jira.assignee || "").trim();
  let assignee = "";
  if (a) assignee = a.toLowerCase() === "currentuser()" ? " AND assignee = currentUser()" : ` AND assignee = "${a}"`;
  return `project = "${config.jira.projectKey}" AND status = "${config.jira.triggerStatus}"${assignee} ORDER BY created ASC`;
}

// ticketKey -> ISO time we last finished it. Seeded from missions.jsonl; a ticket
// is (re)processed when it's new or was updated in Jira after that time.
const lastProcessed = loadLastProcessed();
const attempts = new Map();

function stamp() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function needsProcessing(item) {
  const last = lastProcessed.get(item.key);
  if (!last) return true; // never processed
  return item.updated && new Date(item.updated) > new Date(last); // changed since last run
}

async function tick() {
  // 1) Respond to review feedback on open PRs before picking up anything new.
  await handleReviewFeedback();

  // 2) Then pull tickets from the queue (new, or re-opened/updated since last run).
  let items;
  try {
    items = await searchIssues(jql());
  } catch (e) {
    console.error(`[${stamp()}] Jira search failed: ${e.message}`);
    return;
  }

  const todo = items.filter((it) => needsProcessing(it) && (attempts.get(it.key) ?? 0) < maxAttempts);
  if (todo.length === 0) {
    console.log(`[${stamp()}] no tickets to process (${items.length} match the query)`);
    return;
  }

  console.log(`[${stamp()}] ${todo.length} ticket(s): ${todo.map((t) => t.key).join(", ")}`);
  for (const it of todo) {
    attempts.set(it.key, (attempts.get(it.key) ?? 0) + 1);
    try {
      await runMission(it.key); // handles PR + reviewer + Jira comment + status transition
      lastProcessed.set(it.key, new Date().toISOString());
      attempts.delete(it.key);
    } catch (e) {
      const n = attempts.get(it.key);
      console.error(`✖ ${it.key} failed (attempt ${n}/${maxAttempts}): ${e.message}`);
      if (n >= maxAttempts) {
        // Skip until the ticket is updated again, so we don't loop on a hard failure.
        lastProcessed.set(it.key, new Date().toISOString());
        attempts.delete(it.key);
        console.error(`  giving up on ${it.key} until it changes again`);
      }
    }
  }
}

async function main() {
  console.log(`jira-pr-agent daemon — polling every ${intervalMs / 1000}s`);
  console.log(`JQL: ${jql()}`);
  console.log(`Already processed (from log): ${lastProcessed.size}`);
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

main();
