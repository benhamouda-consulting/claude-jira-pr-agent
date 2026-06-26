// Deterministic git mechanics. The agent never runs git — this module owns it.
import { git } from "./exec.js";
import { config } from "./config.js";

const cwd = config.repo.path;
// Branch from (and later PR into) the integration branch, not production.
const base = config.repo.baseBranch || config.repo.defaultBranch;

export function branchName(key, summary) {
  const slug = summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return `feat/${key}${slug ? "-" + slug : ""}`;
}

// Refuse to run on a dirty tree so we never clobber uncommitted work.
export async function assertClean() {
  const { stdout } = await git(["status", "--porcelain"], { cwd });
  if (stdout) throw new Error(`Working tree at ${cwd} is not clean. Commit or stash first.`);
}

// Discard any leftover working-tree changes (from a prior interrupted run) so the
// daemon self-heals instead of getting stuck. Safe: this clone is daemon-only and
// `git clean` leaves gitignored files (node_modules, .env) intact.
export async function forceClean() {
  await git(["reset", "--hard"], { cwd }).catch(() => {});
  await git(["clean", "-fd"], { cwd }).catch(() => {});
}

export async function prepareBranch(branch) {
  await git(["fetch", "origin", base], { cwd });
  await git(["checkout", base], { cwd });
  await git(["reset", "--hard", `origin/${base}`], { cwd });
  // If the branch already exists locally, reuse it; otherwise create fresh.
  await git(["checkout", "-B", branch], { cwd });
}

export async function hasChanges() {
  const { stdout } = await git(["status", "--porcelain"], { cwd });
  return stdout.length > 0;
}

export async function commitAndPush(branch, message) {
  await git(["add", "-A"], { cwd });
  await git(["commit", "-m", message], { cwd });
  await git(["push", "-u", "origin", branch], { cwd });
}

// Checkpoint-commit the working tree without pushing (used between iterative passes).
export async function commitAll(message) {
  await git(["add", "-A"], { cwd });
  await git(["commit", "-m", message], { cwd });
}

export async function pushBranch(branch) {
  await git(["push", "-u", "origin", branch], { cwd });
}

// Commit everything on whatever branch is currently checked out and push it
// (used when updating an existing PR branch in response to review feedback).
export async function commitAllAndPushCurrent(message) {
  await git(["add", "-A"], { cwd });
  await git(["commit", "-m", message], { cwd });
  await git(["push", "origin", "HEAD"], { cwd });
}

export async function backToBase(branch) {
  await git(["checkout", base], { cwd });
  await git(["branch", "-D", branch], { cwd }).catch(() => {});
}

// Hard cleanup after a failed/aborted run: discard the agent's partial work and
// return to a clean base branch, so the next run isn't blocked by a dirty tree.
// `git clean` leaves gitignored files (node_modules, .env) untouched.
export async function discardAndReset(branch) {
  await git(["reset", "--hard"], { cwd }).catch(() => {});
  await git(["clean", "-fd"], { cwd }).catch(() => {});
  await git(["checkout", base], { cwd }).catch(() => {});
  await git(["branch", "-D", branch], { cwd }).catch(() => {});
}
