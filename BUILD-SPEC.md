# Night Janitor — build spec (for Tirion)

Build a small, clean Node.js (ESM, Node >= 22.18) project in this directory.
package.json already exists with @future-agi/omega-core/sdk/memory 1.9.0 installed.
Write clean code that would pass SonarQube default rules: no unused vars, no
`==`, handle errors, no hardcoded secrets, no console.log in library code
(use a logger that writes to runs/ log files; CLI entry may print).

## What it does
An Omega agent crew patrols a target repo overnight:
1. Reads SonarQube Cloud issues + quality gate for a project key (public API,
   no auth needed for public projects; optional SONAR_TOKEN env).
2. An Omega triage agent picks safe issues (severity MINOR/INFO/MAJOR code
   smells, not vulnerabilities).
3. Fixes are handed to Tirion CLI (`tirion --prompt ...`) in a git worktree
   branch. Nothing merges until SonarQube quality gate passes; on failure the
   branch is dropped and the reason logged.
4. Every step appends a timestamped JSON line to runs/night-<date>.jsonl and
   state is checkpointed to runs/state.json so a killed process resumes
   without redoing finished patrol cycles.
5. In the morning it writes runs/morning-report.md: honest, funny handover.

## Files to create
- `src/config.mjs` — read env: SONAR_PROJECT_KEY, SONAR_ORG, TARGET_REPO_DIR,
  MODEL_BASE_URL (default http://127.0.0.1:1234/v1), MODEL_NAME (default
  deepseek-flash), PATROL_INTERVAL_MS (default 20*60*1000), RUN_HOURS
  (default 6.5), TIRION_BIN (default tirion). Export frozen config object.
- `src/log.mjs` — `createLogger(runsDir)` returning {event(type, data)} that
  appends `{ts: ISO, type, ...data}` JSON lines to runs/night-<YYYY-MM-DD>.jsonl
  (sync append, mkdir recursive). Also `readEvents(runsDir)` reading all
  night-*.jsonl sorted.
- `src/sonar.mjs` — `fetchQualityGate(cfg)`, `fetchIssues(cfg, {severities})`
  using global fetch to https://sonarcloud.io/api/... with optional Bearer
  SONAR_TOKEN; throw with status on !ok. `pickSafeIssues(issues, handledKeys)`
  pure function: filter type CODE_SMELL, severity in MINOR/INFO/MAJOR, not in
  handledKeys, sort by severity rank then creationDate, return max 3.
- `src/tirion-fix.mjs` — `runTirionFix({cfg, issue, workdir})`: spawn
  cfg.tirionBin with --prompt describing the single issue fix, cwd=workdir,
  timeout 10 min, capture stdout/stderr tail; return {ok, exitCode, summary}.
  Use node:child_process spawn, no shell.
- `src/workflow.mjs` — Omega workflow using @future-agi/omega-core:
  imports { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry,
  agentStep, defineWorkflow, inputStep, outputStep, tool, toolStep,
  chatCompletionsModel }.
  Model: chatCompletionsModel({id:"janitor-model", baseUrl: cfg.modelBaseUrl,
  model: cfg.modelName}).
  Tools: `sonar_scan` (returns gate + safe issues), `tirion_fix` (fixes one
  issue in target repo, records branch), `verify_gate` (re-fetch gate).
  Agents: triage agent (tools: []) that decides from scan output which issue
  to fix first or "none"; reporter agent (tools: []) that writes a 3-line
  patrol note. Workflow steps in order: input, toolStep scan, agentStep
  triage, toolStep fix, toolStep verify, agentStep note, output.
  Export `createPatrolRunner(cfg, logger)` returning {runner, workflow} and
  `checkpointSaver(runsDir, logger)` onEvent handler that on
  workflow.checkpointed writes runs/checkpoint.json atomically (tmp+rename)
  and logs it. Export `resumePatrol(cfg, logger)` that resumes from
  runs/checkpoint.json if present.
  IMPORTANT: agent specs must set tools: [] so agents cannot call tools.
  Keep model calls small: instructions ask for <= 60 words.
- `src/night-shift.mjs` — CLI entry. Args: --once (single patrol then exit),
  --hours N, --interval-ms N. Loop: while elapsed < runHours: run one patrol
  workflow (resume from checkpoint if a previous cycle crashed), log
  cycle_start/cycle_done with cycle number persisted in runs/state.json
  (atomic write), sleep interval. Handle SIGTERM/SIGINT: log shutdown, exit 0.
  On startup log shift_start with config summary (no secrets). At end log
  shift_done and generate morning report.
- `src/morning-report.mjs` — `generateMorningReport(runsDir)` reads events,
  writes runs/morning-report.md with sections: headline stats (cycles, issues
  found/fixed/rolled back, gate status), timeline highlights, what needs a
  human. Honest tone, a little funny. Also runnable as CLI.
- `sample/legacy.mjs` — a small module with a few intentional code smells for
  SonarQube to find (unused variable, == comparison, duplicated string
  literal, function with too many parameters is optional). Add a comment that
  these are patrol bait. Export the used functions.
- `test/sonar.test.mjs` — node:test for pickSafeIssues ordering/filtering.
- `test/log.test.mjs` — node:test logger appends and reads back, temp dir.
- `README.md` — title, what it does, architecture (Omega crew + Tirion fixes +
  SonarQube gate), how to run, env vars, pull-the-plug/resume explanation,
  morning report, "Built with Tirion" section noting Tirion was the main
  coding tool and listing other AI tools used (Muse for orchestration),
  Night Shift hackathon note.
- `.gitignore` — node_modules/, runs/*.jsonl, runs/state.json,
  runs/checkpoint.json, .env (keep runs/.gitkeep).
- `runs/.gitkeep` empty.
- `sonar-project.properties` — sonar.projectKey and organization placeholders
  with comments, sources=src,sample, tests=test, exclusions node_modules.

After writing files, run `node --test test/` and fix failures. Do not run the
patrol loop. Keep total code compact but complete; no TODO stubs.
