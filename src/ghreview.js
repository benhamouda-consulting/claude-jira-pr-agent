// GitHub calls made AS the reviewer account. The reviewer daemon sets
// process.env.GH_TOKEN to that account's token (see reviewer-daemon.js), so every gh
// call here acts as that account. Repo is pinned with --repo, so these don't
// depend on the current working directory.
import { run } from "./exec.js";
import { config } from "./config.js";

const REPO = `${config.repo.owner}/${config.repo.name}`;
// Always time out gh calls — on a flaky network a call can otherwise hang forever
// and freeze the whole review cycle before it logs anything.
const gh = (args) => run("gh", args, { timeoutMs: 45000 });

// Open PRs that currently have a review requested from the reviewer account.
export async function listReviewRequested() {
  const { stdout } = await gh([
    "pr", "list", "--repo", REPO, "--state", "open",
    "--search", `review-requested:${config.reviewer.account}`,
    "--json", "number,title,headRefName,headRefOid,baseRefName,author",
  ]);
  return JSON.parse(stdout || "[]");
}

export async function prInfo(number) {
  try {
    const { stdout } = await gh([
      "pr", "view", String(number), "--repo", REPO,
      "--json", "number,title,headRefName,headRefOid,baseRefName,state",
    ]);
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

export async function prDiff(number) {
  const { stdout } = await gh(["pr", "diff", String(number), "--repo", REPO]);
  return stdout;
}

// Submit a formal review as the reviewer account. event: APPROVE | REQUEST_CHANGES | COMMENT.
// `comments` = [{path, line, body}] for inline comments anchored to diff lines.
// GitHub rejects the whole review if any inline line isn't in the diff, so on
// failure we fall back to a body-only review with the findings appended as text —
// nothing is lost, it just isn't line-anchored.
export async function submitReview(number, event, body, comments = []) {
  const endpoint = `repos/${REPO}/pulls/${number}/reviews`;
  const inline = comments.map((c) => ({ path: c.path, line: c.line, side: "RIGHT", body: c.body }));

  if (inline.length) {
    const payload = JSON.stringify({ event, body, comments: inline });
    try {
      await run("gh", ["api", "--method", "POST", endpoint, "--input", "-"], { input: payload, timeoutMs: 45000 });
      return { inlined: inline.length };
    } catch (e) {
      // Most common cause: a target line isn't part of the diff. Fall back below.
      console.warn(`  ⚠ inline review rejected (${e.message.split("\n")[0].slice(0, 120)}); posting body-only`);
    }
  }

  const list = comments.map((c) => `- \`${c.path}:${c.line}\` — ${c.body}`).join("\n");
  const fullBody = list ? `${body}\n\n${list}` : body;
  await gh(["api", "--method", "POST", endpoint, "-f", `event=${event}`, "-f", `body=${fullBody}`]);
  return { inlined: 0 };
}

export async function comment(number, body) {
  await gh(["pr", "comment", String(number), "--repo", REPO, "--body", body]);
}

// Commit date (ISO) for a SHA — used to detect stale /verify confirmations.
export async function commitDate(sha) {
  const { stdout } = await gh(["api", `repos/${REPO}/commits/${sha}`, "--jq", ".commit.committer.date"]);
  return stdout.trim();
}

// Has a HUMAN confirmed /verify after `sinceIso`? A confirmation is a PR comment
// containing "VERIFY: PASS" that is NOT one of the bots' own comments (those start
// with the 🤖 marker). Stale confirmations (before the latest commit) don't count.
export async function verifyConfirmedAfter(number, sinceIso) {
  const { stdout } = await gh(["api", `repos/${REPO}/issues/${number}/comments`, "--paginate"]);
  const comments = JSON.parse(stdout || "[]");
  const since = sinceIso ? Date.parse(sinceIso) : 0;
  return comments.some((c) => {
    const body = (c.body || "").trim();
    if (body.startsWith("🤖")) return false; // ignore bot comments
    if (!/VERIFY:\s*PASS/i.test(body)) return false;
    return Date.parse(c.created_at) >= since;
  });
}
