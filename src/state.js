// Which tickets have already been attempted. Seeded from missions.jsonl so the
// daemon does not reprocess finished tickets after a restart / reboot.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./config.js";

function readMissions() {
  const path = join(ROOT, "missions.jsonl");
  if (!existsSync(path)) return [];
  const rows = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* skip malformed line */
    }
  }
  return rows;
}

export function loadProcessedKeys() {
  const set = new Set();
  for (const r of readMissions()) {
    // A PR was opened, or the agent ran and decided no change was needed:
    // either way we are done with that ticket.
    if (r.ticketKey && (r.result === "pr-opened" || r.result === "no-changes")) {
      set.add(r.ticketKey);
    }
  }
  return set;
}

// ticketKey -> latest `ended` ISO of a completed run. Lets the daemon reprocess a
// ticket that was changed (e.g. re-opened with a new comment) AFTER its last run,
// while still skipping ones that haven't changed.
export function loadLastProcessed() {
  const map = new Map();
  for (const r of readMissions()) {
    if (r.ticketKey && (r.result === "pr-opened" || r.result === "no-changes") && r.ended) {
      const prev = map.get(r.ticketKey);
      if (!prev || new Date(r.ended) > new Date(prev)) map.set(r.ticketKey, r.ended);
    }
  }
  return map;
}

// PR numbers this tool itself opened — used to scope the review-feedback loop so
// it never touches hand-made PRs that happen to share the agent's GitHub account.
export function loadCreatedPrNumbers() {
  const set = new Set();
  for (const r of readMissions()) {
    const m = typeof r.prUrl === "string" && r.prUrl.match(/\/pull\/(\d+)/);
    if (m) set.add(Number(m[1]));
  }
  return set;
}
