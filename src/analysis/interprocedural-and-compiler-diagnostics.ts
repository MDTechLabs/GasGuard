export interface CallTraceStep {
  caller: string;
  callee: string;
  file: string;
  line: number;
  note: string;
}

export interface InterproceduralFindingTrace {
  ruleId: string;
  entryPoint: string;
  steps: CallTraceStep[];
}

export interface SourceUnitNode {
  unit: string;
  imports: string[];
  pragmaVersion?: string;
}

export interface CompilerProfile {
  unit: string;
  compilerVersion: string;
  optimizerEnabled: boolean;
  optimizerRuns: number;
  viaIR: boolean;
}

export interface MetadataDiagnostic {
  code: "MISSING_COMPILER_METADATA" | "CONFLICTING_OPTIMIZER_RUNS" | "VIA_IR_OPTIMIZER_DISABLED";
  unit: string;
  message: string;
}

export function buildInterproceduralEvidenceTrace(
  ruleId: string,
  entryPoint: string,
  steps: CallTraceStep[],
): InterproceduralFindingTrace {
  return {
    ruleId,
    entryPoint,
    steps: steps.map((s) => ({ ...s })),
  };
}

export function detectSourceGraphCycles(units: SourceUnitNode[]): string[][] {
  const adj = new Map<string, string[]>();
  for (const node of [...units].sort((a, b) => a.unit.localeCompare(b.unit))) {
    adj.set(node.unit, [...node.imports].sort());
  }

  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  const cycles: string[][] = [];

  function dfs(u: string) {
    state.set(u, "visiting");
    stack.push(u);
    for (const next of adj.get(u) ?? []) {
      const nextState = state.get(next);
      if (nextState === "visiting") {
        const idx = stack.indexOf(next);
        cycles.push([...stack.slice(idx), next]);
      } else if (!nextState && adj.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(u, "visited");
  }

  for (const u of adj.keys()) {
    if (!state.has(u)) dfs(u);
  }
  return cycles;
}

export function resolveCompilerProfilesForUnits(
  units: SourceUnitNode[],
  defaultVersion = "0.8.24",
): Map<string, string> {
  const resolved = new Map<string, string>();
  for (const node of [...units].sort((a, b) => a.unit.localeCompare(b.unit))) {
    resolved.set(node.unit, node.pragmaVersion?.trim() || defaultVersion);
  }
  return resolved;
}

export function validateOptimizerAndViaIrMetadata(
  profiles: CompilerProfile[],
): MetadataDiagnostic[] {
  const diagnostics: MetadataDiagnostic[] = [];
  for (const p of [...profiles].sort((a, b) => a.unit.localeCompare(b.unit))) {
    if (!p.compilerVersion.trim()) {
      diagnostics.push({
        code: "MISSING_COMPILER_METADATA",
        unit: p.unit,
        message: `Missing compilerVersion for ${p.unit}.`,
      });
    }
    if (!p.optimizerEnabled && p.optimizerRuns > 0) {
      diagnostics.push({
        code: "CONFLICTING_OPTIMIZER_RUNS",
        unit: p.unit,
        message: `Optimizer is disabled for ${p.unit} but optimizerRuns=${p.optimizerRuns} is set.`,
      });
    }
    if (p.viaIR && !p.optimizerEnabled) {
      diagnostics.push({
        code: "VIA_IR_OPTIMIZER_DISABLED",
        unit: p.unit,
        message: `viaIR is enabled for ${p.unit} while optimizerEnabled is false.`,
      });
    }
  }
  return diagnostics;
}
