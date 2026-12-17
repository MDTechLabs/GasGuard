/** Findings must not depend on which parallel worker finishes first. */

import { readFileSync } from "fs";
import * as path from "path";
import { normalizeFindings } from "../../libs/engine/core/result-normalizer";

interface RawFinding {
  ruleId: string;
  location: { file: string; startLine: number };
}

const fixture = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures", "worker-findings.json"), "utf8"),
) as { shards: RawFinding[][]; expected: string[] };

const COMPLETION_ORDERS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

/** One async worker per shard, released in the given order. */
async function runWorkers(order: number[]): Promise<RawFinding[]> {
  const merged: RawFinding[] = [];
  const release: Array<() => void> = [];
  const workers = fixture.shards.map((shard, index) =>
    new Promise<void>((resolve) => {
      release[index] = resolve;
    }).then(() => {
      merged.push(...shard);
    }),
  );
  for (const index of order) {
    release[index]();
    await workers[index];
  }
  return merged;
}

const identify = (findings: RawFinding[]) =>
  findings.map((f) => `${f.location.file}:${f.location.startLine}:${f.ruleId}`);

describe("finding order across parallel workers", () => {
  it("is byte-identical for every completion order and matches the recording", async () => {
    const outputs = new Set<string>();
    for (const order of COMPLETION_ORDERS) {
      const { findings, counts } = normalizeFindings(await runWorkers(order));
      expect(identify(findings)).toEqual(fixture.expected);
      expect(counts.duplicates).toBe(1);
      outputs.add(JSON.stringify(findings));
    }
    expect(outputs.size).toBe(1);
  });

  it("would catch merging worker output without normalizing it", async () => {
    const unsorted = new Set<string>();
    for (const order of COMPLETION_ORDERS) {
      unsorted.add(JSON.stringify(identify(await runWorkers(order))));
    }
    expect(unsorted.size).toBeGreaterThan(1);
  });
});
