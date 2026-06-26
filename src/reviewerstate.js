// Per-PR reviewer memory: which commit was last reviewed, how many change-request
// rounds, the last decision, and whether it was escalated to a human.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./config.js";

const FILE = join(ROOT, "reviewer-state.json");

export function loadState() {
  if (!existsSync(FILE)) return {};
  try {
    return JSON.parse(readFileSync(FILE, "utf8"));
  } catch {
    return {};
  }
}

export function saveState(state) {
  writeFileSync(FILE, JSON.stringify(state, null, 2));
}
