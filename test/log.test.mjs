import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLogger, readEvents } from "../src/log.mjs";

test("logger appends timestamped JSON lines and reads them back in order", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "night-janitor-"));
  try {
    const logger = createLogger(dir);
    logger.event("shift_start", { projectKey: "demo" });
    logger.event("cycle_start", { cycle: 1 });
    logger.event("cycle_done", { cycle: 1, note: "quiet night" });

    const events = readEvents(dir);

    assert.equal(events.length, 3);
    assert.deepEqual(
      events.map((event) => event.type),
      ["shift_start", "cycle_start", "cycle_done"]
    );
    assert.equal(events[0].projectKey, "demo");
    assert.equal(events[1].cycle, 1);
    assert.equal(events[2].note, "quiet night");
    for (const event of events) {
      assert.equal(typeof event.ts, "string");
      assert.ok(!Number.isNaN(Date.parse(event.ts)), `invalid timestamp: ${event.ts}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readEvents returns an empty list for a missing directory", () => {
  const dir = path.join(tmpdir(), `night-janitor-missing-${process.pid}-${Date.now()}`);
  assert.deepEqual(readEvents(dir), []);
});
