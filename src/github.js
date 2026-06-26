// GitHub PR mechanics via the gh CLI (already authenticated as the agent account).
import { gh } from "./exec.js";
import { config } from "./config.js";

const cwd = config.repo.path;
// PRs target the integration branch (development), not production (main).
const base = config.repo.baseBranch || config.repo.defaultBranch;

// Resolve all open review-comment threads on a PR (GraphQL — not in REST). Called
// after the dev pushes fixes for the feedback, so the reviewer's "request changes"
// conversations are marked resolved. Acts as the PR-author account.
export async function resolveReviewThreads(number) {
  const query =
    "query($owner:String!,$repo:String!,$num:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$num){reviewThreads(first:100){nodes{id isResolved}}}}}";
  const { stdout } = await gh([
    "api", "graphql", "-f", `query=${query}`,
    "-f", `owner=${config.repo.owner}`, "-f", `repo=${config.repo.name}`, "-F", `num=${number}`,
  ]);
  const nodes = JSON.parse(stdout)?.data?.repository?.pullRequest?.reviewThreads?.nodes || [];
  const mutation =
    "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}";
  let resolved = 0;
  for (const t of nodes) {
    if (t.isResolved) continue;
    try {
      await gh(["api", "graphql", "-f", `query=${mutation}`, "-f", `id=${t.id}`]);
      resolved++;
    } catch (e) {
      console.warn(`  ⚠ couldn't resolve a thread: ${e.message.split("\n")[0].slice(0, 100)}`);
    }
  }
  return resolved;
}

// Is there already an open PR for this head branch? Prevents duplicating a PR when
// a ticket that already has one is re-set to "ready for development".
export async function findOpenPrByHead(branch) {
  const { stdout } = await gh(["pr", "list", "--state", "open", "--head", branch, "--json", "number,url"], { cwd });
  const arr = JSON.parse(stdout || "[]");
  return arr[0] || null;
}

export async function createPr(branch, title, body, { draft = false } = {}) {
  const args = ["pr", "create", "--base", base, "--head", branch, "--title", title, "--body", body];
  if (draft) args.push("--draft");
  const { stdout } = await gh(args, { cwd });
  // gh prints the PR URL on success.
  const url = stdout.split(/\s+/).find((t) => t.startsWith("http")) || stdout;
  return url;
}

export async function addReviewer(branch, reviewer) {
  // Request review. If `reviewer` is an org (not a user), GitHub rejects this and
  // we surface the error to the caller rather than failing silently.
  await gh(["pr", "edit", branch, "--add-reviewer", reviewer], { cwd });
}

// --- PR review-feedback support ---

// Info for a single PR (used to check the tool-created PRs are still open). Author
// is irrelevant — scoping is done by the missions.jsonl "created" set — so a PR
// opened under a previous agent account is still maintained.
export async function getPrInfo(number) {
  try {
    const { stdout } = await gh(["pr", "view", String(number), "--json", "number,title,headRefName,baseRefName,state"], { cwd });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

// Marker every comment the agent itself posts begins with. We skip these so the
// loop never reacts to its own replies — identifying them by content rather than
// by account, because the agent authors PRs under the same account a human
// reviewer might also use to comment.
const BOT_MARKER = "🤖";
const isAgentComment = (body) => (body || "").trimStart().startsWith(BOT_MARKER);

// All human comments on a PR: conversation comments, review summaries, and inline
// code-review comments. Each item carries a stable `key` for dedup.
export async function getPrFeedback(number) {
  const items = [];

  const { stdout } = await gh(["pr", "view", String(number), "--json", "comments,reviews"], { cwd });
  const data = JSON.parse(stdout);

  for (const c of data.comments || []) {
    if (!c.body?.trim() || isAgentComment(c.body)) continue;
    items.push({ key: `ic:${c.url || c.createdAt}`, author: c.author?.login, body: c.body, where: "conversation" });
  }
  for (const r of data.reviews || []) {
    if (!r.body?.trim() || isAgentComment(r.body)) continue;
    items.push({ key: `rv:${r.submittedAt}:${r.author?.login}`, author: r.author?.login, body: `[${r.state}] ${r.body}`, where: "review" });
  }
  try {
    const { stdout: raw } = await gh(
      ["api", `repos/${config.repo.owner}/${config.repo.name}/pulls/${number}/comments`, "--paginate"],
      { cwd }
    );
    for (const rc of JSON.parse(raw)) {
      if (!rc.body?.trim() || isAgentComment(rc.body)) continue;
      items.push({ key: `rc:${rc.id}`, author: rc.user?.login, body: rc.body, where: `${rc.path}:${rc.line ?? rc.original_line ?? "?"}` });
    }
  } catch {
    /* inline comments are best-effort */
  }
  return items;
}

export async function checkoutPr(number) {
  await gh(["pr", "checkout", String(number)], { cwd });
}

export async function commentOnPr(number, body) {
  await gh(["pr", "comment", String(number), "--body", body], { cwd });
}
