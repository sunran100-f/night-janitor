import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const TAIL_LIMIT = 4000;
const SUMMARY_LIMIT = 1500;
const GIT_TIMEOUT_MS = 60 * 1000;
const SYSTEM_SEARCH_DIRS = Object.freeze(["/usr/local/bin", "/usr/bin", "/bin"]);

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveTirionBin(bin) {
  if (path.isAbsolute(bin) || bin.includes(path.sep)) return bin;
  const localDir = path.join(homedir(), ".local", "bin");
  const candidates = [localDir, ...SYSTEM_SEARCH_DIRS].map((dir) => path.join(dir, bin));
  return candidates.find(isExecutable) ?? bin;
}

function buildChildEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key.toUpperCase() !== "PATH") {
      env[key] = value;
    }
  }
  env.PATH = "/usr/local/bin:/usr/bin:/bin";
  return env;
}

function tail(text, limit = TAIL_LIMIT) {
  const trimmed = String(text ?? "").trim();
  return trimmed.length > limit ? trimmed.slice(-limit) : trimmed;
}

export function buildFixPrompt(issue) {
  return [
    "Fix exactly one SonarQube issue in this repository.",
    `Issue key: ${issue.key}`,
    `Rule: ${issue.rule ?? "unknown"}`,
    `Severity: ${issue.severity ?? "unknown"}`,
    `Type: ${issue.type ?? "CODE_SMELL"}`,
    issue.component ? `Component: ${issue.component}` : "",
    issue.line ? `Line: ${issue.line}` : "",
    `Message: ${issue.message ?? "(no message)"}`,
    "Make the smallest safe change. Do not refactor unrelated code, do not touch secrets or dependencies, and keep existing tests passing.",
    "When done, briefly summarize the change."
  ]
    .filter(Boolean)
    .join("\n");
}

function summarize(stdoutTail, stderrTail, statusLine) {
  const combined = [stdoutTail, stderrTail, statusLine].filter((part) => part !== "").join("\n");
  const trimmed = combined.trim();
  return trimmed.length > SUMMARY_LIMIT ? trimmed.slice(-SUMMARY_LIMIT) : trimmed;
}

export function runTirionFix({ cfg, issue, workdir, timeoutMs = cfg?.fixTimeoutMs ?? DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    const bin = resolveTirionBin(cfg?.tirionBin || "tirion");
    const prompt = buildFixPrompt(issue);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer;

    let child;
    try {
      child = spawn(bin, ["--prompt", prompt], {
        cwd: workdir,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildChildEnv()
      });
    } catch (error) {
      resolve({ ok: false, exitCode: null, summary: `Failed to start ${bin}: ${error?.message ?? error}`, timedOut: false, stdoutTail: "", stderrTail: "" });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout = tail(stdout + chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = tail(stderr + chunk);
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        exitCode: null,
        summary: summarize(tail(stdout), tail(stderr), `Failed to run ${bin}: ${error?.message ?? error}`),
        timedOut,
        stdoutTail: tail(stdout),
        stderrTail: tail(stderr)
      });
    });
    child.on("close", (code, signal) => {
      const statusLine = timedOut
        ? `Tirion timed out after ${Math.round(timeoutMs / 1000)}s.`
        : signal
          ? `Tirion ended with signal ${signal}.`
          : "";
      finish({
        ok: !timedOut && code === 0 && !signal,
        exitCode: code,
        summary: summarize(tail(stdout), tail(stderr), statusLine) || (code === 0 ? "Tirion finished without output." : `Tirion exited with code ${code}.`),
        timedOut,
        stdoutTail: tail(stdout),
        stderrTail: tail(stderr)
      });
    });
  });
}

function runGit(args, cwd, timeoutMs = GIT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", ["-C", cwd, ...args], { shell: false, stdio: ["ignore", "pipe", "pipe"], env: buildChildEnv() });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error?.message ?? String(error) });
      return;
    }
    let out = "";
    let err = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish({ code: -1, stdout: out, stderr: `${err}\ngit timed out`.trim() });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      out = tail(out + chunk);
    });
    child.stderr?.on("data", (chunk) => {
      err = tail(err + chunk);
    });
    child.on("error", (error) => finish({ code: -1, stdout: out, stderr: error?.message ?? String(error) }));
    child.on("close", (code, signal) => {
      finish({ code: signal ? -1 : (code ?? -1), stdout: out, stderr: err || (signal ? `signal ${signal}` : "") });
    });
  });
}

function gitFailure(action, result) {
  return `${action} failed (code ${result.code}): ${tail(result.stderr || result.stdout, 400) || "no git output"}`;
}

export async function createWorktreeBranch({ repoDir, branch, worktreeDir }) {
  mkdirSync(path.dirname(worktreeDir), { recursive: true });
  const result = await runGit(["worktree", "add", "-b", branch, worktreeDir, "HEAD"], repoDir);
  if (result.code === 0) return { ok: true };
  await dropWorktreeBranch({ repoDir, branch, worktreeDir });
  return { ok: false, reason: gitFailure("git worktree add", result) };
}

export async function dropWorktreeBranch({ repoDir, branch, worktreeDir }) {
  if (worktreeDir) {
    await runGit(["worktree", "remove", "--force", worktreeDir], repoDir, 30 * 1000);
  }
  await runGit(["worktree", "prune"], repoDir, 30 * 1000);
  if (branch) {
    await runGit(["branch", "-D", branch], repoDir, 30 * 1000);
  }
}

export async function commitWorktreeChanges({ worktreeDir, message }) {
  const status = await runGit(["status", "--porcelain"], worktreeDir);
  if (status.code !== 0) return { committed: false, reason: gitFailure("git status", status) };
  if (status.stdout.trim() === "") {
    return { committed: false, reason: "Tirion exited ok but left no changes to commit." };
  }
  const add = await runGit(["add", "-A"], worktreeDir);
  if (add.code !== 0) return { committed: false, reason: gitFailure("git add", add) };
  const commit = await runGit(
    ["-c", "user.name=Night Janitor", "-c", "user.email=night-janitor@localhost", "commit", "-m", message],
    worktreeDir
  );
  if (commit.code !== 0) return { committed: false, reason: gitFailure("git commit", commit) };
  const head = await runGit(["rev-parse", "HEAD"], worktreeDir);
  return { committed: true, commit: head.code === 0 ? head.stdout.trim() : null };
}

export async function mergeBranch({ repoDir, branch }) {
  const merge = await runGit(["-c", "user.name=Night Janitor", "-c", "user.email=night-janitor@localhost", "merge", "--no-edit", branch], repoDir);
  if (merge.code === 0) return { merged: true };
  await runGit(["merge", "--abort"], repoDir);
  return { merged: false, reason: gitFailure(`git merge ${branch}`, merge) };
}
