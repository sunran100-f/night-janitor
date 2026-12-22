import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

function dateStamp(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function logFileFor(runsDir, date) {
  return path.join(path.resolve(runsDir), `night-${dateStamp(date)}.jsonl`);
}

export function createLogger(runsDir) {
  const dir = path.resolve(runsDir);
  mkdirSync(dir, { recursive: true });
  const event = (type, data = {}) => {
    const record = { ts: new Date().toISOString(), type, ...data };
    appendFileSync(logFileFor(dir, new Date(record.ts)), `${JSON.stringify(record)}\n`, "utf8");
  };
  return { event, runsDir: dir };
}

export function readEvents(runsDir) {
  const dir = path.resolve(runsDir);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((name) => /^night-\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name))
    .sort();
  const events = [];
  for (const file of files) {
    const raw = readFileSync(path.join(dir, file), "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      try {
        events.push(JSON.parse(trimmed));
      } catch {
        // Skip a torn line left by a killed process; the rest of the log stays readable.
      }
    }
  }
  return events.sort((a, b) => String(a.ts ?? "").localeCompare(String(b.ts ?? "")));
}

export function readState(runsDir) {
  const file = path.join(path.resolve(runsDir), "state.json");
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeJsonAtomic(file, value) {
  const resolved = path.resolve(file);
  mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(tmp, resolved);
}

export function writeState(runsDir, state) {
  writeJsonAtomic(path.join(path.resolve(runsDir), "state.json"), state);
}
