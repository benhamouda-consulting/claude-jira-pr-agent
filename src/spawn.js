// Spawns the headless Claude Code agent and streams its progress.
//
// Windows note: a global `claude` install is a `claude.cmd` shim, and Node's spawn
// (shell:false) cannot execute .cmd files. So we resolve the shim to the cli.js it
// wraps and run it with `node` directly — keeping shell:false so the long
// --append-system-prompt arg needs no escaping.
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, copyFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { config, ROOT } from "./config.js";

// Run the agent under a dedicated CLAUDE_CONFIG_DIR so it never inherits the
// user's global ~/.claude/settings.json (which points at a different checkout of
// this project and would lure the agent into editing the wrong directory).
// Credentials are copied in fresh each run so the login stays valid.
function ensureAgentConfig() {
  const cfgDir = join(ROOT, "agent-config");
  mkdirSync(cfgDir, { recursive: true });
  const creds = join(homedir(), ".claude", ".credentials.json");
  if (existsSync(creds)) copyFileSync(creds, join(cfgDir, ".credentials.json"));
  if (!existsSync(join(cfgDir, "settings.json"))) writeFileSync(join(cfgDir, "settings.json"), "{}\n");
  return cfgDir;
}

function resolveClaude() {
  const bin = config.agent.claudeBin;
  if (process.platform !== "win32") return { cmd: bin, prefix: [] };

  // All PATH matches (claude, claude.cmd, claude.ps1, …). Node can't run .cmd/.ps1
  // with shell:false, so resolve to the real .exe/.js the shim points at.
  let matches = [];
  try {
    matches = execFileSync("where", [bin], { encoding: "utf8" })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    throw new Error(
      `'${bin}' not found on PATH. Install the CLI: npm i -g @anthropic-ai/claude-code, then 'claude login'.`
    );
  }

  const exeOnPath = matches.find((m) => m.toLowerCase().endsWith(".exe"));
  if (exeOnPath) return { cmd: exeOnPath, prefix: [] };

  const cmdShim = matches.find((m) => m.toLowerCase().endsWith(".cmd"));
  if (cmdShim) {
    const dir = dirname(cmdShim);
    const text = readFileSync(cmdShim, "utf8");
    const m = text.match(/"?([^"\r\n]*\.(?:exe|js))"?/i);
    if (m) {
      const target = m[1].replace(/%~?dp0%/gi, dir);
      if (existsSync(target)) {
        return target.toLowerCase().endsWith(".js")
          ? { cmd: process.execPath, prefix: [target] }
          : { cmd: target, prefix: [] };
      }
    }
    // Last resort: route the shim through cmd.exe.
    return { cmd: process.env.ComSpec || "cmd.exe", prefix: ["/c", cmdShim] };
  }

  throw new Error(`Could not resolve a runnable '${bin}' from: ${matches.join(", ")}`);
}

export function runAgent({ systemPrompt, mission, cwd, model }) {
  const { cmd, prefix } = resolveClaude();
  // The mission is fed via stdin (not an argv arg) so a large diff/ticket can't
  // exceed the OS command-line length limit (Windows ~32K -> ENAMETOOLONG).
  const args = [
    ...prefix,
    "-p",
    "--append-system-prompt",
    systemPrompt,
    "--model",
    model || config.agent.model,
    "--permission-mode",
    "bypassPermissions",
    "--output-format",
    "stream-json",
    "--verbose",
  ];

  const configDir = ensureAgentConfig();

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    });
    child.stdin.write(mission);
    child.stdin.end();

    let buffer = "";
    let resultText = "";
    let cost = null;
    let isError = false;

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        logEvent(event);
        if (event.type === "result") {
          resultText = event.result || "";
          cost = event.total_cost_usd ?? null;
          isError = event.is_error === true || event.subtype !== "success";
        }
      }
    });

    child.stderr.on("data", (d) => process.stderr.write(d));

    const timeoutMs = (config.agent.timeoutMinutes || 30) * 60_000;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Agent timed out after ${config.agent.timeoutMinutes} min`));
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to start agent: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && !resultText) {
        reject(new Error(`Agent exited ${code}`));
      } else {
        resolve({ resultText, cost, isError });
      }
    });
  });
}

function logEvent(event) {
  if (event.type === "assistant" && event.message?.content) {
    for (const block of event.message.content) {
      if (block.type === "tool_use") console.log(`  · ${block.name}`);
      else if (block.type === "text" && block.text.trim())
        console.log(`  ${block.text.trim().split("\n")[0].slice(0, 100)}`);
    }
  } else if (event.type === "result") {
    const c = event.total_cost_usd != null ? ` ($${event.total_cost_usd.toFixed(4)})` : "";
    console.log(`  → agent finished${c}`);
  }
}
