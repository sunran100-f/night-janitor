import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@future-agi/omega-core";
import { errorMessage } from "./clock.mjs";
import { readState, writeJsonAtomic, writeState } from "./log.mjs";
import { fetchIssues, fetchQualityGate, pickSafeIssues, SAFE_SEVERITIES } from "./sonar.mjs";
import {
  commitWorktreeChanges,
  createWorktreeBranch,
  dropWorktreeBranch,
  mergeBranch,
  runTirionFix
} from "./tirion-fix.mjs";

const AGENT_TOOLS = Object.freeze([]);
const MODEL_ID = "janitor-model";

function textOf(output) {
  if (typeof output === "string") return output;
  if (output === null || typeof output !== "object") return "";
  const { content } = output;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") return part.text;
        return "";
      })
      .join("\n");
  }
  return "";
}

function chooseIssue(decisionText, safeIssues) {
  if (!Array.isArray(safeIssues) || safeIssues.length === 0) return null;
  const text = String(decisionText ?? "");
  const matched = safeIssues.find((issue) => typeof issue.key === "string" && text.includes(issue.key));
  if (matched) return matched;
  if (/\bnone\b/iu.test(text)) return null;
  return safeIssues[0];
}

function compactIssue(issue) {
  return {
    key: issue.key,
    rule: issue.rule ?? null,
    severity: issue.severity ?? null,
    type: issue.type ?? null,
    component: issue.component ?? null,
    line: issue.line ?? null,
    message: issue.message ?? "",
    creationDate: issue.creationDate ?? null
  };
}

function markHandled(runsDir, issueKey) {
  if (!issueKey) return;
  const state = readState(runsDir);
  const handled = new Set(Array.isArray(state.handledIssueKeys) ? state.handledIssueKeys : []);
  handled.add(issueKey);
  writeState(runsDir, { ...state, handledIssueKeys: [...handled], updatedAt: new Date().toISOString() });
}

function worktreeDirFor(runsDir, branch) {
  return path.join(path.resolve(runsDir), "worktrees", branch.replace(/\//gu, "-"));
}

function buildTools(cfg, logger) {
  const sonarScan = tool({
    name: "sonar_scan",
    description: "Fetch the SonarQube Cloud quality gate and the safe code-smell issues for the configured project.",
    inputSchema: { cycle: "number" },
    execute: async (input) => {
      const state = readState(cfg.runsDir);
      const cycle = Number.isInteger(input?.cycle)
        ? input.cycle
        : Number.isInteger(state.cycle)
          ? state.cycle
          : 0;
      const handled = new Set(Array.isArray(state.handledIssueKeys) ? state.handledIssueKeys : []);
      let gate;
      let issues;
      try {
        gate = await fetchQualityGate(cfg);
        issues = await fetchIssues(cfg, { severities: SAFE_SEVERITIES });
      } catch (error) {
        if (error?.status === 404) {
          const scan = {
            at: new Date().toISOString(),
            cycle,
            gate: { status: "NOT_FOUND", conditions: [] },
            openIssues: 0,
            safeIssues: [],
            error: errorMessage(error)
          };
          writeState(cfg.runsDir, { ...state, lastScan: scan, updatedAt: new Date().toISOString() });
          logger.event("scan_done", {
            cycle,
            gateStatus: "NOT_FOUND",
            openIssues: 0,
            safeIssues: 0,
            issueKeys: [],
            error: scan.error
          });
          return scan;
        }
        throw error;
      }
      const safeIssues = pickSafeIssues(issues, handled).map(compactIssue);
      const scan = {
        at: new Date().toISOString(),
        cycle,
        gate: { status: gate.status, conditions: gate.conditions },
        openIssues: issues.length,
        safeIssues
      };
      writeState(cfg.runsDir, { ...state, lastScan: scan, updatedAt: new Date().toISOString() });
      logger.event("scan_done", {
        cycle,
        gateStatus: gate.status,
        openIssues: issues.length,
        safeIssues: safeIssues.length,
        issueKeys: safeIssues.map((issue) => issue.key)
      });
      return scan;
    }
  });

  const tirionFix = tool({
    name: "tirion_fix",
    description: "Fix exactly one triaged SonarQube issue in a fresh git worktree branch of the target repo.",
    inputSchema: { decision: "string" },
    execute: async (input) => {
      const state = readState(cfg.runsDir);
      const scan = state.lastScan ?? {};
      const safeIssues = Array.isArray(scan.safeIssues) ? scan.safeIssues : [];
      const cycle = Number.isInteger(scan.cycle) ? scan.cycle : Number.isInteger(state.cycle) ? state.cycle : 0;
      const decision = typeof input?.decision === "string" ? input.decision : textOf(input);
      const issue = chooseIssue(decision, safeIssues);
      if (!issue) {
        const reason = safeIssues.length === 0 ? "No safe issues were available to fix." : "Triage chose no issue.";
        logger.event("fix_skipped", { cycle, reason, triage: decision.slice(0, 200) });
        return { cycle, attempted: false, skipped: true, issueKey: null, branch: null, ok: false, reason };
      }

      const safeKey = String(issue.key).replace(/[^A-Za-z0-9._-]/gu, "-").slice(0, 60);
      const branch = `night-janitor/${safeKey}-${Date.now().toString(36)}`;
      const worktree = worktreeDirFor(cfg.runsDir, branch);
      logger.event("fix_started", { cycle, issueKey: issue.key, branch, worktree });

      const created = await createWorktreeBranch({ repoDir: cfg.targetRepoDir, branch, worktreeDir: worktree });
      if (!created.ok) {
        logger.event("fix_failed", { cycle, issueKey: issue.key, branch, reason: created.reason });
        return { cycle, attempted: true, issueKey: issue.key, branch, worktree, ok: false, error: created.reason, commit: null, summary: created.reason };
      }

      const fix = await runTirionFix({ cfg, issue, workdir: worktree });
      let commit = { committed: false, reason: "Tirion did not finish successfully." };
      if (fix.ok) {
        commit = await commitWorktreeChanges({
          worktreeDir: worktree,
          message: `night-janitor: fix ${issue.key} (${issue.rule ?? "code smell"})`
        });
      }
      const ok = fix.ok && commit.committed;
      const error = ok ? null : fix.ok ? commit.reason : fix.summary;
      const outcome = {
        cycle,
        attempted: true,
        issueKey: issue.key,
        branch,
        worktree,
        ok,
        exitCode: fix.exitCode,
        commit: commit.committed ? commit.commit : null,
        summary: fix.summary,
        error
      };
      logger.event(ok ? "fix_done" : "fix_failed", {
        cycle,
        issueKey: issue.key,
        branch,
        exitCode: fix.exitCode,
        committed: commit.committed,
        reason: error
      });
      return outcome;
    }
  });

  const verifyGate = tool({
    name: "verify_gate",
    description: "Re-fetch the SonarQube quality gate; merge the fix branch only when the gate passes, otherwise drop it.",
    inputSchema: {
      cycle: "number",
      issueKey: "string",
      branch: "string",
      worktree: "string",
      attempted: "boolean",
      ok: "boolean",
      exitCode: "number",
      commit: "string",
      summary: "string",
      error: "string",
      reason: "string"
    },
    execute: async (input) => {
      const state = readState(cfg.runsDir);
      const cycle = Number.isInteger(input?.cycle)
        ? input.cycle
        : Number.isInteger(state.lastScan?.cycle)
          ? state.lastScan.cycle
          : Number.isInteger(state.cycle)
            ? state.cycle
            : 0;
      const issueKey = input?.issueKey ?? null;
      const branch = input?.branch ?? null;
      const worktree = input?.worktree ?? (branch ? worktreeDirFor(cfg.runsDir, branch) : null);

      if (!branch || input?.attempted !== true) {
        const reason = input?.reason ?? "No fix was attempted.";
        logger.event("gate_skipped", { cycle, issueKey, reason });
        return { cycle, issueKey, branch: null, gateStatus: state.lastScan?.gate?.status ?? "UNKNOWN", verified: false, merged: false, dropped: false, reason };
      }

      if (input?.ok !== true) {
        await dropWorktreeBranch({ repoDir: cfg.targetRepoDir, branch, worktreeDir: worktree });
        markHandled(cfg.runsDir, issueKey);
        const reason = `Fix failed before verification: ${input?.error ?? "unknown error"}`;
        logger.event("branch_dropped", { cycle, issueKey, branch, reason });
        return { cycle, issueKey, branch, gateStatus: null, verified: false, merged: false, dropped: true, reason };
      }

      let gate;
      try {
        gate = await fetchQualityGate(cfg);
      } catch (error) {
        await dropWorktreeBranch({ repoDir: cfg.targetRepoDir, branch, worktreeDir: worktree });
        markHandled(cfg.runsDir, issueKey);
        const reason = `Quality gate check failed: ${errorMessage(error)}`;
        logger.event("branch_dropped", { cycle, issueKey, branch, reason });
        return { cycle, issueKey, branch, gateStatus: null, verified: false, merged: false, dropped: true, reason };
      }

      if (gate.status !== "OK") {
        await dropWorktreeBranch({ repoDir: cfg.targetRepoDir, branch, worktreeDir: worktree });
        markHandled(cfg.runsDir, issueKey);
        const reason = `Quality gate is ${gate.status}.`;
        logger.event("gate_verified", { cycle, issueKey, branch, gateStatus: gate.status, merged: false, dropped: true });
        logger.event("branch_dropped", { cycle, issueKey, branch, reason });
        return { cycle, issueKey, branch, gateStatus: gate.status, verified: true, merged: false, dropped: true, reason };
      }

      const merge = await mergeBranch({ repoDir: cfg.targetRepoDir, branch });
      await dropWorktreeBranch({ repoDir: cfg.targetRepoDir, branch, worktreeDir: worktree });
      markHandled(cfg.runsDir, issueKey);

      if (!merge.merged) {
        logger.event("gate_verified", { cycle, issueKey, branch, gateStatus: gate.status, merged: false, dropped: true });
        logger.event("branch_dropped", { cycle, issueKey, branch, reason: merge.reason });
        return { cycle, issueKey, branch, gateStatus: gate.status, verified: true, merged: false, dropped: true, reason: merge.reason };
      }

      logger.event("gate_verified", { cycle, issueKey, branch, gateStatus: gate.status, merged: true, dropped: false });
      logger.event("branch_merged", { cycle, issueKey, branch, commit: input?.commit ?? null });
      return { cycle, issueKey, branch, gateStatus: gate.status, verified: true, merged: true, dropped: false, reason: null };
    }
  });

  return { sonarScan, tirionFix, verifyGate };
}

const triageAgent = {
  id: "triage-agent",
  name: "Triage Agent",
  model: MODEL_ID,
  tools: AGENT_TOOLS,
  temperature: 0,
  instructions:
    "You are the night janitor's triage agent. You receive SonarQube scan JSON with safe code-smell issues. " +
    "Pick the single issue to fix first: highest severity (MAJOR over MINOR over INFO), then oldest. " +
    "Reply with only the issue key or the word none. Do not use tools. At most 60 words."
};

const reporterAgent = {
  id: "reporter-agent",
  name: "Reporter Agent",
  model: MODEL_ID,
  tools: AGENT_TOOLS,
  temperature: 0,
  instructions:
    "You are the night janitor's reporter. You receive the patrol result JSON (triage, fix, gate). " +
    "Write a 3-line patrol note for the morning handover: what was attempted, what happened, what is needed next. " +
    "Be honest and a little funny. Do not use tools. At most 60 words."
};

export function createPatrolRunner(cfg, logger) {
  const { sonarScan, tirionFix, verifyGate } = buildTools(cfg, logger);

  const providers = new ProviderRegistry().register(
    chatCompletionsModel({ id: MODEL_ID, baseUrl: cfg.modelBaseUrl, model: cfg.modelName })
  );
  const tools = new ToolRegistry()
    .register(sonarScan)
    .register(tirionFix)
    .register(verifyGate);
  const runtime = new OmegaRuntime({ providers, tools, autoTracing: false, streaming: "off" });

  const workflow = defineWorkflow({
    id: "night-patrol",
    name: "Night Patrol",
    description: "Scan SonarQube, triage safely, fix with Tirion in a worktree, and merge only behind a passing quality gate.",
    steps: [
      inputStep(),
      toolStep("scan", "sonar_scan", { arguments: { cycle: "{{input.cycle}}" } }),
      agentStep("triage", triageAgent, { input: "Scan JSON: {{nodes.scan.content}}" }),
      toolStep("fix", "tirion_fix", { arguments: { decision: "{{nodes.triage.content}}" } }),
      toolStep("verify", "verify_gate", { input: "{{nodes.fix.content}}" }),
      agentStep("note", reporterAgent, {
        input:
          "Patrol result: triage={{nodes.triage.content}} fix={{nodes.fix.content}} verify={{nodes.verify.content}}"
      }),
      outputStep("output", { inputFrom: "nodes.note.content" })
    ]
  }).workflow;

  const saveCheckpoint = checkpointSaver(cfg.runsDir, logger);
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [triageAgent, reporterAgent],
    onEvent: async (event) => {
      await saveCheckpoint(event);
      if (event.kind === "workflow.step.started") {
        logger.event("step_started", { step: event.nodeId, kind: event.nodeKind, superstep: event.superstep });
      } else if (event.kind === "workflow.step.finished") {
        logger.event("step_finished", {
          step: event.nodeId,
          kind: event.nodeKind,
          status: event.step?.status ?? "succeeded",
          superstep: event.superstep
        });
      } else if (event.kind === "workflow.step.failed") {
        logger.event("step_failed", {
          step: event.nodeId,
          kind: event.nodeKind,
          error: event.error ?? "unknown error",
          superstep: event.superstep
        });
      } else if (event.kind === "workflow.finished") {
        logger.event("patrol_finished", { runId: event.workflowRunId });
      } else if (event.kind === "workflow.failed") {
        logger.event("patrol_failed", { runId: event.workflowRunId, error: event.error ?? "unknown error" });
      }
    }
  });

  return { runner, workflow };
}

export function checkpointSaver(runsDir, logger) {
  return async (event) => {
    if (event?.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    const file = path.join(path.resolve(runsDir), "checkpoint.json");
    const record = {
      savedAt: new Date().toISOString(),
      workflowId: event.workflowId,
      workflowRunId: event.workflowRunId,
      traceId: event.traceId,
      checkpoint: event.checkpoint
    };
    try {
      writeJsonAtomic(file, record);
      logger.event("checkpoint_saved", {
        checkpointId: event.checkpoint.id,
        phase: event.checkpoint.phase,
        superstep: event.checkpoint.superstep,
        runId: event.workflowRunId
      });
    } catch (error) {
      logger.event("checkpoint_error", { message: errorMessage(error) });
    }
  };
}

export function readSavedCheckpoint(runsDir) {
  const file = path.join(path.resolve(runsDir), "checkpoint.json");
  if (!existsSync(file)) return null;
  try {
    const record = JSON.parse(readFileSync(file, "utf8"));
    if (record && typeof record === "object" && record.checkpoint && typeof record.checkpoint === "object") {
      return record.checkpoint;
    }
  } catch {
    return null;
  }
  return null;
}

export async function resumePatrol(cfg, logger) {
  const { runner, workflow } = createPatrolRunner(cfg, logger);
  const state = readState(cfg.runsDir);
  const cycle = Number.isInteger(state.cycle) && state.cycle > 0 ? state.cycle : 1;
  const runInput = { input: { cycle } };
  const checkpoint = readSavedCheckpoint(cfg.runsDir);
  if (checkpoint && checkpoint.phase !== "finished") {
    logger.event("patrol_resume", {
      cycle,
      checkpointId: checkpoint.id ?? null,
      phase: checkpoint.phase ?? null,
      superstep: checkpoint.superstep ?? null
    });
    return runner.resume(workflow, runInput, { checkpoint });
  }
  logger.event("patrol_start", { cycle });
  return runner.run(workflow, runInput);
}

export function clearSavedCheckpoint(runsDir) {
  rmSync(path.join(path.resolve(runsDir), "checkpoint.json"), { force: true });
}
