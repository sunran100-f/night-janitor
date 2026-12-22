export const SAFE_SEVERITIES = Object.freeze(["MINOR", "INFO", "MAJOR"]);
const SAFE_SEVERITY_SET = new Set(SAFE_SEVERITIES);
const SEVERITY_RANK = Object.freeze({ MAJOR: 0, MINOR: 1, INFO: 2 });
const MAX_SAFE_ISSUES = 3;

function requireProjectKey(cfg) {
  if (!cfg?.sonarProjectKey) {
    throw new Error("SONAR_PROJECT_KEY is required to query SonarQube.");
  }
}

function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.codePointAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

async function sonarGet(cfg, pathname, params) {
  requireProjectKey(cfg);
  const base = stripTrailingSlashes(String(cfg.sonarHostUrl || "https://sonarcloud.io"));
  const url = new URL(`${base}${pathname}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  const headers = { accept: "application/json" };
  if (cfg.sonarToken) headers.authorization = `Bearer ${cfg.sonarToken}`;
  let response;
  try {
    response = await fetch(url, { headers });
  } catch (error) {
    const wrapped = new Error(`SonarQube request failed for ${url.pathname}: ${error?.message ?? error}`);
    wrapped.cause = error;
    throw wrapped;
  }
  if (!response.ok) {
    const error = new Error(`SonarQube request failed (${response.status} ${response.statusText}): ${url.pathname}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export async function fetchQualityGate(cfg) {
  const data = await sonarGet(cfg, "/api/qualitygates/project_status", {
    projectKey: cfg.sonarProjectKey,
    organization: cfg.sonarOrg
  });
  const status = data?.projectStatus ?? data ?? {};
  return {
    status: typeof status.status === "string" ? status.status : "UNKNOWN",
    conditions: Array.isArray(status.conditions) ? status.conditions : []
  };
}

export async function fetchIssues(cfg, { severities = [] } = {}) {
  const data = await sonarGet(cfg, "/api/issues/search", {
    componentKeys: cfg.sonarProjectKey,
    organization: cfg.sonarOrg,
    severities: severities.length > 0 ? severities.join(",") : undefined,
    resolved: "false",
    pspo: "1",
    ps: "100"
  });
  return Array.isArray(data?.issues) ? data.issues : [];
}

function severityRank(severity) {
  return SEVERITY_RANK[severity] ?? Number.MAX_SAFE_INTEGER;
}

export function pickSafeIssues(issues, handledKeys = []) {
  const handled = handledKeys instanceof Set ? handledKeys : new Set(handledKeys ?? []);
  return (Array.isArray(issues) ? issues : [])
    .filter((issue) => issue !== null && typeof issue === "object")
    .filter((issue) => issue.type === "CODE_SMELL")
    .filter((issue) => SAFE_SEVERITY_SET.has(issue.severity))
    .filter((issue) => !handled.has(issue.key))
    .sort((a, b) => {
      const bySeverity = severityRank(a.severity) - severityRank(b.severity);
      if (bySeverity !== 0) return bySeverity;
      const byDate = String(a.creationDate ?? "").localeCompare(String(b.creationDate ?? ""));
      if (byDate !== 0) return byDate;
      return String(a.key ?? "").localeCompare(String(b.key ?? ""));
    })
    .slice(0, MAX_SAFE_ISSUES);
}
