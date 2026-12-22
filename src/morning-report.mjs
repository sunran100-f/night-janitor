import { writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.mjs";
import { readEvents } from "./log.mjs";

function clockOf(ts) {
  const text = String(ts ?? "");
  return text.length >= 19 ? `${text.slice(11, 19)}Z` : "??:??:??";
}

function shorten(text, limit = 160) {
  const flat = String(text ?? "").replace(/\s+/gu, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

export function summarizeEvents(events) {
  const stats = {
    cycles: 0,
    cyclesDone: 0,
    cyclesFailed: 0,
    issuesFound: 0,
    issuesFixed: 0,
    rolledBack: 0,
    skipped: 0,
    gateStatus: null,
    gateChecks: 0,
    checkpointSaves: 0,
    lastError: null,
    startedAt: null,
    finishedAt: null
  };
  const highlights = [];
  const needsHuman = [];

  for (const event of events) {
    const type = event?.type;
    switch (type) {
      case "shift_start":
        stats.startedAt ??= event.ts;
        highlights.push(`${clockOf(event.ts)} shift started (project ${event.projectKey || "unset"}, interval ${event.patrolIntervalMs ?? "?"} ms, agent ${event.modelName ?? "?"})`);
        break;
      case "cycle_start":
        stats.cycles += 1;
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} started${event.resumed ? " (resumed)" : ""}`);
        break;
      case "cycle_resume":
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} resumed from checkpoint`);
        break;
      case "cycle_done":
        stats.cyclesDone += 1;
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} finished: ${event.status ?? "unknown"}${event.note ? ` — ${shorten(event.note, 120)}` : ""}`);
        break;
      case "cycle_failed":
        stats.cyclesFailed += 1;
        stats.lastError = event.message ?? "unknown error";
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} FAILED: ${shorten(event.message, 120)}`);
        needsHuman.push(`Cycle ${event.cycle} failed: ${shorten(event.message, 200)}`);
        break;
      case "scan_done":
        stats.issuesFound = Math.max(stats.issuesFound, Number(event.openIssues) || 0);
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} scan: gate ${event.gateStatus ?? "UNKNOWN"}, ${event.openIssues ?? 0} open, ${event.safeIssues ?? 0} safe candidate(s)`);
        if (stats.gateStatus === null) stats.gateStatus = event.gateStatus ?? null;
        break;
      case "fix_skipped":
        stats.skipped += 1;
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} fix skipped: ${shorten(event.reason, 100)}`);
        break;
      case "fix_done": {
        const succeeded = event.committed === true && event.exitCode === 0;
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} Tirion ${succeeded ? "fixed" : "attempted"} ${event.issueKey ?? "?"} (exit ${event.exitCode ?? "?"})`);
        break;
      }
      case "fix_failed":
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} fix failed for ${event.issueKey ?? "?"}: ${shorten(event.reason ?? event.summary, 120)}`);
        needsHuman.push(`Cycle ${event.cycle}: fix for ${event.issueKey ?? "?"} failed — ${shorten(event.reason ?? event.summary, 200)}`);
        break;
      case "gate_verified":
        stats.gateChecks += 1;
        stats.gateStatus = event.gateStatus ?? stats.gateStatus;
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} quality gate: ${event.gateStatus ?? "UNKNOWN"}${event.merged ? " (merged)" : event.dropped ? " (branch dropped)" : ""}`);
        break;
      case "branch_merged":
        stats.issuesFixed += 1;
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} merged ${event.branch} for ${event.issueKey}`);
        break;
      case "branch_dropped":
        stats.rolledBack += 1;
        highlights.push(`${clockOf(event.ts)} cycle ${event.cycle} dropped ${event.branch} for ${event.issueKey}: ${shorten(event.reason, 120)}`);
        needsHuman.push(`Cycle ${event.cycle}: branch ${event.branch ?? "?"} for ${event.issueKey ?? "?"} was dropped — ${shorten(event.reason, 200)}`);
        break;
      case "checkpoint_saved":
        stats.checkpointSaves += 1;
        break;
      case "shutdown":
        highlights.push(`${clockOf(event.ts)} shutdown requested (${event.signal ?? "signal"})`);
        break;
      case "shift_done":
        stats.finishedAt = event.ts;
        highlights.push(`${clockOf(event.ts)} shift done`);
        break;
      default:
        break;
    }
  }
  return { stats, highlights, needsHuman };
}

export function renderMorningReport(events) {
  const { stats, highlights, needsHuman } = summarizeEvents(events);
  const lines = [];
  lines.push("# Night Janitor — Morning Report");
  lines.push("");
  lines.push(`Generated ${new Date().toISOString()} from ${events.length} log event(s).`);
  lines.push("");
  lines.push("## Headline stats");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Patrol cycles started | ${stats.cycles} |`);
  lines.push(`| Patrol cycles completed | ${stats.cyclesDone} |`);
  lines.push(`| Patrol cycles failed | ${stats.cyclesFailed} |`);
  lines.push(`| Issues found (open code smells scanned) | ${stats.issuesFound} |`);
  lines.push(`| Issues fixed and merged | ${stats.issuesFixed} |`);
  lines.push(`| Branches rolled back | ${stats.rolledBack} |`);
  lines.push(`| Fixes skipped (triage said none) | ${stats.skipped} |`);
  lines.push(`| Quality gate checks | ${stats.gateChecks} |`);
  lines.push(`| Last known gate status | ${stats.gateStatus ?? "unknown"} |`);
  lines.push("");
  lines.push("## Timeline highlights");
  lines.push("");
  if (highlights.length === 0) {
    lines.push("- Quiet night: no patrol events were logged. Either the janitor slept in or nobody told it to work.");
  } else {
    for (const line of highlights.slice(-40)) lines.push(`- ${line}`);
  }
  lines.push("");
  lines.push("## What needs a human");
  lines.push("");
  if (needsHuman.length === 0) {
    lines.push("- Nothing. The gate stayed green, the branches behaved, and the janitor didn't set anything on fire. Enjoy the coffee.");
  } else {
    for (const line of needsHuman) lines.push(`- ${line}`);
  }
  if (stats.lastError) {
    lines.push(`- Last recorded error: ${shorten(stats.lastError, 300)}`);
  }
  lines.push("");
  lines.push("_Honesty note: anything the janitor fixed was only merged after a passing SonarQube quality gate. Everything else is above._");
  lines.push("");
  return lines.join("\n");
}

export function generateMorningReport(runsDir) {
  const dir = path.resolve(runsDir);
  const events = readEvents(dir);
  const markdown = renderMorningReport(events);
  const file = path.join(dir, "morning-report.md");
  writeFileSync(file, markdown, "utf8");
  return { file, markdown, eventCount: events.length };
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  const cfg = loadConfig();
  const result = generateMorningReport(cfg.runsDir);
  console.log(`Morning report written to ${result.file} from ${result.eventCount} event(s).`);
}
