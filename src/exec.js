// Promise wrapper around child_process.spawn. shell:false everywhere — args are
// passed as an array so no shell quoting/length issues (important for long prompts).
import { spawn } from "node:child_process";

export function run(cmd, args, { cwd, inherit = false, timeoutMs, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: inherit ? "inherit" : [input != null ? "pipe" : "ignore", "pipe", "pipe"],
      shell: false,
    });

    if (input != null && child.stdin) {
      child.stdin.write(input);
      child.stdin.end();
    }

    let stdout = "";
    let stderr = "";
    if (!inherit) {
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
    }

    let timer;
    if (timeoutMs) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out after ${timeoutMs}ms: ${cmd} ${args.join(" ")}`));
      }, timeoutMs);
    }

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to start "${cmd}": ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      else reject(new Error(`${cmd} ${args.join(" ")} exited ${code}\n${stderr || stdout}`));
    });
  });
}

export const git = (args, opts) => run("git", args, opts);
export const gh = (args, opts) => run("gh", args, opts);
