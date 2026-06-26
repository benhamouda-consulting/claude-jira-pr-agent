// Reviewer daemon: acts as the reviewer account and reviews PRs on a
// poll loop. Separate process / separate clone from the dev daemon.
// Start: npm run reviewer  (or via the logon launcher).
import { writeSync } from "node:fs";
import { config } from "./config.js";
import { run } from "./exec.js";
import { reviewCycle } from "./reviewer.js";

// Write logs synchronously to fd so they flush to the redirected log file per line.
// (Node block-buffers console output to a redirected file, which made the daemon
// look frozen even while it was working.)
function flushLog(fd, args) {
  const line = args.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n";
  try { writeSync(fd, line); } catch {}
}
console.log = (...a) => flushLog(1, a);
console.error = (...a) => flushLog(2, a);

const intervalMs = (config.reviewer.pollSeconds ?? 200) * 1000;
const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);

// Make every gh call in this process act as the reviewer account. Fetch the token
// from the keyring with GH_TOKEN unset (so gh reads stored creds, not the env).
async function refreshToken() {
  delete process.env.GH_TOKEN;
  const { stdout } = await run("gh", ["auth", "token", "--user", config.reviewer.account]);
  const token = stdout.trim();
  if (!token) throw new Error(`no stored token for ${config.reviewer.account}`);
  process.env.GH_TOKEN = token;
}

async function main() {
  console.log(`reviewer daemon — acting as ${config.reviewer.account}, polling every ${intervalMs / 1000}s`);
  console.log(`review clone: ${config.reviewer.reviewClonePath}`);
  for (;;) {
    try {
      await refreshToken();
      await reviewCycle();
    } catch (e) {
      console.error(`[${stamp()}] ${e.message}`);
    }
    console.log(`[${stamp()}] poll complete — next in ${intervalMs / 1000}s`); // heartbeat
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

main();
