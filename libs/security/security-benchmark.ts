/**
 * Scores detectors against a labelled corpus. The report has no timestamps, so
 * the same corpus, detectors and release always produce the same bytes.
 */
import { createHash } from "crypto";

export interface BenchmarkCase {
  id: string;
  detector: string;
  vulnerable: boolean;
  source: string[];
}

export type Detectors = Record<string, (source: string) => boolean>;

export function runSecurityBenchmark(cases: BenchmarkCase[], detectors: Detectors, release: string) {
  const results = Object.keys(detectors)
    .sort()
    .map((name) => {
      const own = cases.filter((c) => c.detector === name);
      const flagged = own.map((c) => ({
        vulnerable: c.vulnerable,
        found: detectors[name](c.source.join("\n")),
      }));
      const count = (vulnerable: boolean, found: boolean) =>
        flagged.filter((f) => f.vulnerable === vulnerable && f.found === found).length;

      return {
        detector: name,
        truePositives: count(true, true),
        falseNegatives: count(true, false),
        falsePositives: count(false, true),
        trueNegatives: count(false, false),
      };
    });

  // A detector without both kinds of case proves nothing, so it does not pass.
  const passed = results.every(
    (r) => r.truePositives > 0 && r.trueNegatives > 0 && r.falseNegatives === 0 && r.falsePositives === 0,
  );

  return {
    schemaVersion: 1,
    release,
    corpusSha256: createHash("sha256").update(JSON.stringify(cases)).digest("hex"),
    results,
    passed,
  };
}
