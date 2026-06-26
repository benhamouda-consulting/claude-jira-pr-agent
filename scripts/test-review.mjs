// Manual reviewer test:  node scripts/test-review.mjs <prNumber> [--post]
// Dry run by default (shows what would be posted). --post actually submits.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config, ROOT } from "../src/config.js";
import { run } from "../src/exec.js";
import { prInfo, submitReview } from "../src/ghreview.js";
import { runAgent } from "../src/spawn.js";
import { buildMission, parseReview } from "../src/reviewer.js";

// Act as the reviewer account, same as the daemon.
process.env.GH_TOKEN = execFileSync("gh", ["auth", "token", "--user", config.reviewer.account], { encoding: "utf8" }).trim();

const num = Number(process.argv[2]);
const post = process.argv.includes("--post");
const clone = config.reviewer.reviewClonePath;
const prompt = readFileSync(join(ROOT, "agent", "reviewer-system-prompt.md"), "utf8");

const info = await prInfo(num);
if (!info) { console.error(`PR #${num} not found`); process.exit(1); }
console.log(`PR #${num}: ${info.title} @ ${info.headRefOid.slice(0, 7)}`);

await run("git", ["fetch", "origin", info.headRefName], { cwd: clone });
await run("git", ["checkout", "-B", info.headRefName, `origin/${info.headRefName}`], { cwd: clone });

const ticket = (info.title.match(/([A-Za-z]+-\d+)/) || [])[1] || null;
console.log("running reviewer agent…");
const { resultText } = await runAgent({ systemPrompt: prompt, mission: await buildMission(info, ticket), cwd: clone });

const { decision, summary, findings } = parseReview(resultText);
console.log("\n=== PARSED REVIEW ===");
console.log("decision :", decision);
console.log("summary  :", summary);
console.log(`findings : ${findings.length}`);
for (const f of findings) console.log(`   • ${f.path}:${f.line} — ${f.body}`);

if (post && decision === "request_changes") {
  const res = await submitReview(num, "REQUEST_CHANGES", summary, findings);
  console.log(`\nPOSTED REQUEST_CHANGES — ${res.inlined}/${findings.length} comments inline`);
} else if (post && decision === "approve") {
  console.log("\n(approve — not auto-posting an approval in the test)");
} else {
  console.log("\n(DRY RUN — nothing posted; add --post to submit)");
}
