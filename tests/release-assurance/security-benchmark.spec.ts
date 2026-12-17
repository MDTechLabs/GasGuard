/** Detection quality on a fixed corpus, reported for every release. */

import { readFileSync, writeFileSync } from "fs";
import * as path from "path";
import {
  BenchmarkCase,
  Detectors,
  runSecurityBenchmark,
} from "../../libs/security/security-benchmark";
import { detectNonceReuse } from "../../rules/security/signatures/detect-nonce-reuse";
import { detectUnsafeSignatureRecovery } from "../../rules/security/signatures/detect-unsafe-signature-recovery";

const corpus = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures", "security-benchmark-corpus.json"), "utf8"),
) as BenchmarkCase[];

const detectors: Detectors = {
  "sig-nonce-reuse": (source) => detectNonceReuse(source).findings.length > 0,
  "unsafe-signature-recovery": (source) => detectUnsafeSignatureRecovery(source).detected,
};

const release = process.env.GITHUB_REF_NAME ?? "local";

describe("security benchmark", () => {
  it("finds every vulnerable case and nothing else, reproducibly", () => {
    const report = runSecurityBenchmark(corpus, detectors, release);
    const output = process.env.SECURITY_BENCHMARK_REPORT;
    if (output) writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);

    expect(report).toEqual(runSecurityBenchmark(corpus, detectors, release));
    expect(report.passed).toBe(true);
  });

  it("blocks a detector that stops reporting", () => {
    const blind: Detectors = { ...detectors, "sig-nonce-reuse": () => false };
    const report = runSecurityBenchmark(corpus, blind, release);

    expect(report.passed).toBe(false);
    expect(report.results[0].falseNegatives).toBe(1);
  });
});
