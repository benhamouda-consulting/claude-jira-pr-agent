// Tracks which PR review comments the agent has already handled, so it only
// reacts to genuinely new feedback (keyed by stable comment id/url).
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./config.js";

const FILE = join(ROOT, "pr-state.json");

export function loadSeen() {
  if (!existsSync(FILE)) return new Set();
  try {
    return new Set(JSON.parse(readFileSync(FILE, "utf8")).processedCommentKeys || []);
  } catch {
    return new Set();
  }
}

export function saveSeen(set) {
  writeFileSync(FILE, JSON.stringify({ processedCommentKeys: [...set] }, null, 2));
}
