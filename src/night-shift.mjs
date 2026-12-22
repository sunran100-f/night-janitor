import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { errorMessage, sleep } from "./clock.mjs";
import { loadConfig } from "./config.mjs";
import { createLogger, readState, writeState } from "./log.mjs";
import { generateMorningReport } from "./morning-report.mjs";
import { clearSavedCheckpoint, resumePatrol } from "./workflow.mjs";

const USAGE = `Usage: node src/night-shift.mjs [--once] [--hours N] [--interval-ms N]

  --once          run a single patrol cycle, then exit
  --hours N       override RUN_HOURS for this shift
  --interval-ms N override PATROL_INTERVAL_MS for this shift
  -h, --help      show this help`;

function parsePositive(value, flag) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive number, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

export function parseArgs(argv) {
  const options = { once: false, hours: null, intervalMs: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--once") {
      options.once = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--hours") {
      options.hours = parsePositive(argv[i + 1], "--hours");
      i += 1;
    } else if (arg.startsWith("--hours=")) {
      options.hours = parsePositive(arg.slice("--hours=".length), "--hours");
    } else if (arg === "--interval-ms") {
      options.intervalMs = parsePositive(argv[i + 1], "--interval-ms");
      i += 1;
    } else if (arg.startsWith("--interval-ms=")) {
      options.intervalMs = parsePositive(arg.slice("--interval-ms=".length), "--interval-ms");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function noteFromOutput(output) {
  if (typeof output === "string") return output.trim();
  if (output === null || typeof output !== "object") return "";
  const { content, note } = output;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") return part.text;
        return "";
      })
      .join("")
      .trim();
  }
  return typeof note === "string" ? note.trim() : "";
}

function describeFailure(result) {
  if (!result) return "Workflow returned no result.";
  if (result.refusal && typeof result.refusal === "object") {
    return String(result.refusal.message ?? result.refusal.code ?? JSON.stringify(result.refusal));
  }
  const { output } = result;
  if (output && typeof output === "object" && !Array.isArray(output)) {
    if (typeof output.error === "string") return output.error;
    if (typeof output.message === "string") return output.message;
  }
  return typeof result.stopReason === "string" ? result.stopReason : "Workflow ended without succeeding.";
}

async function runCycle(cfg, logger) {
  const state = readState(cfg.runsDir);
  const checkpointPath = path.join(cfg.runsDir, "checkpoint.json");
  const resumable = state.status === "running" && existsSync(checkpointPath);
  const now = new Date().toISOString();
  let cycle;
  if (resumable && Number.isInteger(state.cycle) && state.cycle > 0) {
    cycle = state.cycle;
    logger.event("cycle_resume", { cycle });
  } else {
    cycle = (Number.isInteger(state.cycle) ? state.cycle : 0) + 1;
    writeState(cfg.runsDir, { ...state, cycle, status: "running", startedAt: now, updatedAt: now });
    logger.event("cycle_start", { cycle });
  }

  let result;
  try {
    result = await resumePatrol(cfg, logger);
  } catch (error) {
    const message = errorMessage(error);
    logger.event("cycle_failed", { cycle, status: "error", message });
    clearSavedCheckpoint(cfg.runsDir);
    const latest = readState(cfg.runsDir);
    const finishedAt = new Date().toISOString();
    writeState(cfg.runsDir, {
      ...latest,
      status: "idle",
      cycle,
      finishedAt,
      updatedAt: finishedAt,
      lastCycle: { cycle, status: "error", error: message }
    });
    return { cycle, status: "failed", note: "", message };
  }

  const status = result?.status ?? "failed";
  let note = "";
  if (status === "succeeded") {
    note = noteFromOutput(result.output);
    logger.event("cycle_done", { cycle, status, note, runId: result.id ?? null, supersteps: result.supersteps ?? null });
  } else {
    const message = describeFailure(result);
    logger.event("cycle_failed", { cycle, status, runId: result?.id ?? null, message });
  }
  clearSavedCheckpoint(cfg.runsDir);
  const latest = readState(cfg.runsDir);
  const finishedAt = new Date().toISOString();
  writeState(cfg.runsDir, {
    ...latest,
    status: "idle",
    cycle,
    finishedAt,
    updatedAt: finishedAt,
    lastCycle: { cycle, status, note: note || null }
  });
  return { cycle, status, note };
}

function summarizeConfig(cfg) {
  return {
    projectKey: cfg.sonarProjectKey || "unset",
    organization: cfg.sonarOrg || "unset",
    targetRepoDir: cfg.targetRepoDir,
    modelBaseUrl: cfg.modelBaseUrl,
    modelName: cfg.modelName,
    patrolIntervalMs: cfg.patrolIntervalMs,
    runHours: cfg.runHours,
    tirionBin: cfg.tirionBin,
    tokenConfigured: Boolean(cfg.sonarToken)
  };
}

async function main() {
  let cli;
  try {
    cli = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(errorMessage(error));
    console.error(USAGE);
    process.exitCode = 2;
    return 2;
  }
  if (cli.help) {
    console.log(USAGE);
    return 0;
  }

  const base = loadConfig();
  const cfg = Object.freeze({
    ...base,
    runHours: cli.hours ?? base.runHours,
    patrolIntervalMs: cli.intervalMs ?? base.patrolIntervalMs
  });
  const logger = createLogger(cfg.runsDir);

  logger.event("shift_start", { ...summarizeConfig(cfg), once: cli.once });
  console.log(
    `Night Janitor on duty — project ${cfg.sonarProjectKey || "unset"}, ` +
      `${cli.once ? "one patrol" : `${cfg.runHours}h shift every ${Math.round(cfg.patrolIntervalMs / 1000)}s`}.`
  );

  const controller = new AbortController();
  let shutdownSignal = null;
  const requestShutdown = (signal) => {
    if (shutdownSignal) return;
    shutdownSignal = signal;
    logger.event("shutdown", { signal, cycle: readState(cfg.runsDir).cycle ?? null });
    controller.abort();
  };
  process.on("SIGTERM", () => requestShutdown("SIGTERM"));
  process.on("SIGINT", () => requestShutdown("SIGINT"));

  const deadline = Date.now() + cfg.runHours * 60 * 60 * 1000;
  let exitCode = 0;
  let stopReason = "hours_elapsed";
  try {
    for (;;) {
      if (controller.signal.aborted) {
        stopReason = `signal:${shutdownSignal}`;
        break;
      }
      await runCycle(cfg, logger);
      if (cli.once) {
        stopReason = "once";
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        stopReason = "hours_elapsed";
        break;
      }
      if (controller.signal.aborted) {
        stopReason = `signal:${shutdownSignal}`;
        break;
      }
      await sleep(Math.min(cfg.patrolIntervalMs, remaining), controller.signal);
    }
  } catch (error) {
    exitCode = 1;
    stopReason = "error";
    logger.event("shift_error", { message: errorMessage(error) });
    console.error(`Night Janitor stopped unexpectedly: ${errorMessage(error)}`);
  }

  logger.event("shift_done", { reason: stopReason, exitCode });
  const report = generateMorningReport(cfg.runsDir);
  console.log(`Morning report written to ${report.file}`);
  return exitCode;
}

const isCli = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  const code = await main();
  process.exitCode = code;
}
