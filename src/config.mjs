import path from "node:path";

function positiveNumber(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(`${name} must be a positive number, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

export function loadConfig(env = process.env) {
  const targetRepoDir = env.TARGET_REPO_DIR || process.cwd();
  const runsDir = env.RUNS_DIR || path.resolve(process.cwd(), "runs");
  const cfg = {
    sonarProjectKey: env.SONAR_PROJECT_KEY || "",
    sonarOrg: env.SONAR_ORG || "",
    sonarHostUrl: env.SONAR_HOST_URL || "https://sonarcloud.io",
    sonarToken: env.SONAR_TOKEN || "",
    targetRepoDir,
    runsDir,
    modelBaseUrl: env.MODEL_BASE_URL || "http://127.0.0.1:1234/v1",
    modelName: env.MODEL_NAME || "deepseek-flash",
    patrolIntervalMs: positiveNumber(env.PATROL_INTERVAL_MS, 20 * 60 * 1000, "PATROL_INTERVAL_MS"),
    runHours: positiveNumber(env.RUN_HOURS, 6.5, "RUN_HOURS"),
    tirionBin: env.TIRION_BIN || "tirion",
    fixTimeoutMs: positiveNumber(env.TIRION_FIX_TIMEOUT_MS, 10 * 60 * 1000, "TIRION_FIX_TIMEOUT_MS")
  };
  return Object.freeze(cfg);
}

export const config = loadConfig();

export default config;
