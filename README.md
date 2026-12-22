# Night Janitor

An Omega agent crew that patrols a target repository overnight. It reads SonarQube Cloud issues and the quality gate, triages the safe ones, hands single-issue fixes to the Tirion CLI in a git worktree branch, merges **nothing** until the quality gate passes, and leaves an honest (and slightly funny) morning report.

## What it does

1. **Scan** — `sonar_scan` reads the project's quality gate and open code-smell issues from the SonarQube Cloud public API (optional `SONAR_TOKEN` for private projects).
2. **Triage** — an Omega triage agent picks the single issue to fix first (highest severity, then oldest), or says `none`. It has no tools.
3. **Fix** — `tirion_fix` creates a fresh git worktree branch and runs `tirion --prompt "..."` on exactly one issue. Changes are committed on the branch only.
4. **Verify** — `verify_gate` re-fetches the quality gate. If it is `OK`, the branch is merged; otherwise the branch and worktree are dropped and the reason is logged.
5. **Report** — a reporter agent writes a 3-line patrol note, and at the end of the shift `runs/morning-report.md` summarizes cycles, issues found/fixed/rolled back, the gate status, timeline highlights, and what needs a human.

## Architecture

```
night-shift.mjs (CLI loop + state + signals)
  └─ workflow.mjs: Omega workflow "night-patrol"
       input → sonar_scan → triage agent → tirion_fix → verify_gate → reporter agent → output
         |                     |               |              |
         | OmegaRuntime        | no tools      | Tirion CLI   | SonarQube gate
         | ProviderRegistry    | (<=60 words)  | in git       | OK → merge
         | ToolRegistry        |               | worktree     | else → drop branch
  └─ log.mjs: runs/night-<YYYY-MM-DD>.jsonl + runs/state.json + runs/checkpoint.json
  └─ morning-report.mjs: runs/morning-report.md
```

- **Omega crew** — `@future-agi/omega-core` runs the workflow (`AgentWorkflowRunner`, `OmegaRuntime`, `ProviderRegistry`, `ToolRegistry`, `chatCompletionsModel`). Agents are configured with `tools: []` so they cannot call tools.
- **Tirion fixes** — `src/tirion-fix.mjs` spawns `TIRION_BIN` with `--prompt` (no shell), a 10-minute timeout, and captures stdout/stderr tails. It also wraps `git worktree add/remove`, commit, and merge.
- **SonarQube gate** — no merge happens without a passing quality gate; failed branches are deleted and logged.
- **Checkpoints** — every `workflow.checkpointed` event atomically writes `runs/checkpoint.json` (tmp + rename), and each cycle's number/status lives in `runs/state.json`.

## How to run

Requires Node.js >= 22.18.

```bash
npm install
export SONAR_PROJECT_KEY=your_key SONAR_ORG=your_org TARGET_REPO_DIR=/path/to/repo
npm start
```

Scripts:

- `npm start` — run the overnight shift (`node src/night-shift.mjs`)
- `npm run patrol` — one patrol cycle (`node src/night-shift.mjs --once`)
- `npm run report` — regenerate `runs/morning-report.md` from the logs
- `npm test` — `node --test` (whole test directory)

CLI flags for `src/night-shift.mjs`:

- `--once` — run a single patrol then exit
- `--hours N` — override `RUN_HOURS`
- `--interval-ms N` — override `PATROL_INTERVAL_MS`

Do **not** run the patrol loop against a repo you do not want touched; it expects a working local model endpoint (default `http://127.0.0.1:1234/v1`).

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `SONAR_PROJECT_KEY` | (required) | SonarQube project key |
| `SONAR_ORG` | `""` | SonarQube Cloud organization key |
| `SONAR_HOST_URL` | `https://sonarcloud.io` | SonarQube API base URL |
| `SONAR_TOKEN` | `""` | Optional bearer token for private projects (never logged) |
| `TARGET_REPO_DIR` | current directory | Git repository to patrol and fix |
| `RUNS_DIR` | `./runs` | Where logs, state, checkpoints, worktrees and reports live |
| `MODEL_BASE_URL` | `http://127.0.0.1:1234/v1` | OpenAI-compatible chat completions base URL |
| `MODEL_NAME` | `deepseek-flash` | Model name sent to the endpoint |
| `PATROL_INTERVAL_MS` | `1200000` (20 min) | Sleep between patrol cycles |
| `RUN_HOURS` | `6.5` | Shift length in hours |
| `TIRION_BIN` | `tirion` | Tirion CLI executable |
| `TIRION_FIX_TIMEOUT_MS` | `600000` (10 min) | Timeout for one Tirion fix run |

## Pull the plug / resume

- Every step appends a JSON line to `runs/night-<date>.jsonl` (sync append).
- After every workflow superstep, `runs/checkpoint.json` is written atomically (tmp + rename), and `runs/state.json` records the current cycle and `status: "running"`.
- If you `kill -9` the process (or the laptop dies), just start it again. On startup `night-shift` sees `status === "running"` plus a checkpoint file, logs `cycle_resume`, and calls `resumePatrol(...)` so completed workflow steps (scan, triage, fix, verify…) are not redone. Only the unfinished remainder runs.
- `SIGTERM` / `SIGINT` logs a `shutdown` event, lets the current patrol cycle finish, logs `shift_done`, writes the morning report, and exits 0.
- A finished cycle clears `checkpoint.json` and flips state back to `idle`, so the next start begins a fresh cycle number.

## Morning report

`runs/morning-report.md` is generated at the end of the shift and on demand (`npm run report`). It contains:

- **Headline stats** — cycles started/completed/failed, issues found/fixed/rolled back, skipped fixes, quality gate checks and last gate status.
- **Timeline highlights** — timestamped scan/fix/gate/merge/drop events.
- **What needs a human** — failed cycles, dropped branches with their reasons, failed fixes (or "Nothing. Enjoy the coffee.").

## Built with Tirion

Tirion was the main coding tool for this project — it wrote the source files, tests, and docs in this repository. Other AI tools used:

- **Muse** — for orchestration and session coordination.

Built for the **Night Shift hackathon**: an agent crew that works the graveyard shift so the morning standup has fewer excuses.

## Project layout

```
src/config.mjs          env config (frozen)
src/log.mjs             JSONL event logger + events reader + atomic state
src/sonar.mjs           SonarQube Cloud API + pickSafeIssues
src/tirion-fix.mjs      Tirion CLI runner + git worktree helpers
src/workflow.mjs        Omega patrol workflow, checkpoint saver, resume
src/night-shift.mjs     CLI loop, cycle state, signals
src/morning-report.mjs  morning-report.md generator (also CLI)
src/clock.mjs           errorMessage + abortable sleep helpers
sample/legacy.mjs       intentional patrol bait (smells for SonarQube)
test/                   node:test suites
runs/                   logs, state, checkpoints, reports (gitignored except .gitkeep)
```
