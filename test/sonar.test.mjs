import assert from "node:assert/strict";
import { test } from "node:test";
import { pickSafeIssues } from "../src/sonar.mjs";

function issue(overrides) {
  return {
    key: "k",
    type: "CODE_SMELL",
    severity: "MINOR",
    creationDate: "2024-01-01T00:00:00+0000",
    rule: "S0000",
    message: "smell",
    ...overrides
  };
}

test("pickSafeIssues keeps only safe code smells that were not handled", () => {
  const issues = [
    issue({ key: "major" }),
    issue({ key: "vuln", type: "VULNERABILITY", severity: "MAJOR" }),
    issue({ key: "bug", type: "BUG", severity: "MAJOR" }),
    issue({ key: "blocker", severity: "BLOCKER" }),
    issue({ key: "critical", severity: "CRITICAL" }),
    issue({ key: "handled-minor", severity: "MINOR" }),
    issue({ key: "info", severity: "INFO" })
  ];

  const picked = pickSafeIssues(issues, new Set(["handled-minor"]));

  assert.deepEqual(
    picked.map((item) => item.key),
    ["major", "info"]
  );
});

test("pickSafeIssues orders by severity rank then oldest creationDate", () => {
  const issues = [
    issue({ key: "info-new", severity: "INFO", creationDate: "2024-03-01T00:00:00+0000" }),
    issue({ key: "minor-new", severity: "MINOR", creationDate: "2024-02-01T00:00:00+0000" }),
    issue({ key: "minor-old", severity: "MINOR", creationDate: "2023-01-01T00:00:00+0000" }),
    issue({ key: "major-new", severity: "MAJOR", creationDate: "2024-05-01T00:00:00+0000" }),
    issue({ key: "major-old", severity: "MAJOR", creationDate: "2022-06-01T00:00:00+0000" })
  ];

  const picked = pickSafeIssues(issues);

  assert.deepEqual(
    picked.map((item) => item.key),
    ["major-old", "major-new", "minor-old"]
  );
});

test("pickSafeIssues returns at most three issues without mutating input", () => {
  const issues = [
    issue({ key: "a", severity: "MAJOR" }),
    issue({ key: "b", severity: "MAJOR" }),
    issue({ key: "c", severity: "MAJOR" }),
    issue({ key: "d", severity: "MAJOR" })
  ];
  const originalOrder = issues.map((item) => item.key);

  const picked = pickSafeIssues(issues, []);

  assert.equal(picked.length, 3);
  assert.deepEqual(
    picked.map((item) => item.key),
    ["a", "b", "c"]
  );
  assert.deepEqual(
    issues.map((item) => item.key),
    originalOrder
  );
});

test("pickSafeIssues tolerates empty or malformed input", () => {
  assert.deepEqual(pickSafeIssues([], []), []);
  assert.deepEqual(pickSafeIssues(null, []), []);
  const picked = pickSafeIssues([null, issue({ key: "ok" })], new Set());
  assert.equal(picked.length, 1);
  assert.equal(picked[0].key, "ok");
});
