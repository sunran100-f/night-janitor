// Patrol bait: these smells are intentional so the Night Janitor patrol has
// something harmless to find on SonarQube. Do not "fix" them in production code.

const legacyBanner = "legacy module loaded";

const RECORD_PREFIX = "Legacy record";

export function formatLabel(name, kind) {
  if (kind == "user") {
    return "Legacy record: " + name;
  }
  if (kind == "team") {
    return "Legacy record: " + name + " (team)";
  }
  return "Legacy record: " + name + " (other)";
}

export function summarizeRecord(id, name, kind, owner, region, tier) {
  const label = formatLabel(name, kind);
  return `${RECORD_PREFIX} #${id} | ${label} | owner=${owner} | region=${region} | tier=${tier}`;
}

export function isLegacyRecord(record) {
  if (record == null) {
    return false;
  }
  return String(record).startsWith(RECORD_PREFIX);
}
