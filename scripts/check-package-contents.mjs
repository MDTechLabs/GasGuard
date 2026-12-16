#!/usr/bin/env node
/**
 * Fails when a publishable package would ship test fixtures or secrets (#1585).
 *
 *   node scripts/check-package-contents.mjs packages/cli [report.json]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FORBIDDEN_PATHS = [
  /(^|\/)(__fixtures__|__tests__|fixtures|tests?)\//,
  /\.(spec|test)\.(d\.)?[cm]?[jt]s(\.map)?$/,
  /(^|\/)\.env(\.|$)/,
  /\.(pem|key)$/,
];

const SECRETS = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["aws access key", /AKIA[0-9A-Z]{16}/],
  ["github token", /gh[pousr]_[A-Za-z0-9]{36}/],
  ["stellar secret seed", /(?<![A-Z2-7])S[A-Z2-7]{55}(?![A-Z2-7])/],
];

export function inspectPackage(root, files) {
  const violations = [];
  const entries = files.map((file) => {
    const content = readFileSync(path.join(root, file));
    if (FORBIDDEN_PATHS.some((rule) => rule.test(file))) {
      violations.push({ file, reason: "test or fixture file" });
    }
    const text = content.toString("utf8");
    for (const [name, rule] of SECRETS) {
      // only the kind is reported, never the matched value
      if (rule.test(text)) violations.push({ file, reason: name });
    }
    return { file, sha256: createHash("sha256").update(content).digest("hex") };
  });
  return { entries, violations };
}

function main(dir, reportPath) {
  if (!dir) throw new Error("usage: check-package-contents.mjs <package-dir> [report.json]");
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const packed = JSON.parse(
    execFileSync(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: dir, encoding: "utf8" }),
  )[0];
  const files = packed.files.map((f) => f.path);
  if (!files.some((f) => f.startsWith("dist/"))) {
    throw new Error("nothing built under dist/, build the package before checking it");
  }
  const { entries, violations } = inspectPackage(dir, files);
  if (reportPath) {
    const report = { name: packed.name, version: packed.version, node: process.version, entries, violations };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  }
  for (const v of violations) console.error(`${v.file}: ${v.reason}`);
  if (violations.length) process.exitCode = 1;
  else console.log(`${packed.name}: ${files.length} files, clean`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv[2], process.argv[3]);
