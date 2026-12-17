import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectPackage } from "./check-package-contents.mjs";

function makePackage(files) {
  const root = mkdtempSync(path.join(tmpdir(), "pkg-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
  return inspectPackage(root, Object.keys(files));
}

describe("package contents check (issue #1585)", () => {
  it("passes a clean build", () => {
    assert.deepEqual(makePackage({ "dist/index.js": "module.exports = 1;" }).violations, []);
  });

  it("blocks a fixture that carries a secret", () => {
    // built at runtime so this file holds no secret-shaped literal
    const fake = `AKIA${"A".repeat(16)}`;
    const { violations } = makePackage({ "dist/fixtures/config.txt": `key=${fake}` });
    assert.deepEqual(
      violations.map((v) => v.reason),
      ["test or fixture file", "aws access key"],
    );
    assert.ok(!JSON.stringify(violations).includes(fake));
  });

  it("fails instead of skipping a file it cannot read", () => {
    assert.throws(() => inspectPackage(tmpdir(), ["does-not-exist-1585.js"]));
  });
});
