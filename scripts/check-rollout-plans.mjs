#!/usr/bin/env node
/** A detector pack ships only with a staged rollout plan that limits the damage (#1583). */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function checkPlan(plan) {
  const errors = [];
  const { packId, candidateVersion, stages, gate } = plan ?? {};
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(packId ?? "")) errors.push("bad packId");
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(candidateVersion ?? "")) errors.push("bad candidateVersion");
  if (!Array.isArray(stages) || !stages.every((s, i) => typeof s === "number" && s > (stages[i - 1] ?? 0))) {
    errors.push("stages must be strictly increasing numbers");
  } else {
    if (stages[0] > 10) errors.push("first stage must be 10 percent or less");
    if (stages.at(-1) !== 100) errors.push("last stage must be 100");
  }
  if (!(gate?.minSamples >= 20)) errors.push("gate.minSamples must be at least 20");
  if (!(gate?.maxFailureRatio >= 0 && gate.maxFailureRatio <= 0.05)) errors.push("gate.maxFailureRatio must be 0 to 0.05");
  if (gate?.autoRollback !== true) errors.push("gate.autoRollback must be true");
  return errors;
}

function main(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  if (!files.length) throw new Error(`no rollout plans in ${dir}`);
  for (const file of files) {
    const errors = checkPlan(JSON.parse(readFileSync(path.join(dir, file), "utf8")));
    for (const error of errors) console.error(`${file}: ${error}`);
    if (errors.length) process.exitCode = 1;
    else console.log(`${file}: ok`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv[2] ?? "rules/rollout-plans");
