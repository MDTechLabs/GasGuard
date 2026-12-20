/**
 * solidity-declarations — maps every visible declaration of a contract (functions, modifiers and
 * state variables) back to the original source location where it was declared, including
 * declarations that are inherited from a base contract.
 *
 * It sits on top of `buildSourceModel`, so linearization and override rules are the same as in the
 * rest of the security lib. Offsets, lines and columns refer to the unmodified source text, never
 * to the masked copy. Output order follows the source, so the same input always gives the same
 * output.
 *
 * Limits: bases that are not defined in the analyzed source are listed in `unresolvedBases` and
 * their declarations are never guessed at. Compilers older than 0.6 are rejected with a
 * diagnostic because `virtual` and `override` do not exist there.
 */
import { Diagnostic, lineColumn, prepareSource } from './solidity-lite';
import { ContractModel, buildSourceModel, signatureOf } from './solidity-inheritance';

export interface StructuredDiagnostic extends Diagnostic {
  /** What the caller can do to get a complete result. */
  remediation: string;
}

const REMEDIATION: Record<string, string> = {
  'invalid-input': 'Pass the Solidity source as a string.',
  'empty-input': 'Pass a non-empty Solidity source file.',
  'source-too-large': 'Split the project into smaller source units and analyze them one at a time.',
  'no-contract': 'Pass a file that declares at least one contract, library or interface.',
  'unbalanced-delimiters': 'Fix the unbalanced braces or parentheses so the file compiles with solc.',
  'unterminated-contract': 'Close the contract body with a matching brace.',
  'inconsistent-linearization': 'Reorder the base list so it follows Solidity C3 linearization (most base-like first).',
  'unsupported-compiler': 'Use `pragma solidity` 0.6.0 or later, or compile with a newer solc before analysis.',
  'unsupported-field-type': 'Use value types, mappings, string, bytes or dynamic arrays in the struct, or document its layout by hand.',
  'unterminated-struct': 'Close the struct body with a matching brace.',
  'assembly-slot-assignment': 'Review the assembly by hand; the slot it selects is not interpreted.',
  'library-state-variable': 'Remove the variable or mark it constant; libraries cannot hold state.',
  'ambiguous-contract-name': 'Rename one of the contracts, or analyze the units in separate runs.',
  'unresolved-base': 'Add the source unit that defines this base to the analysis, or vendor the dependency.',
};

export function withRemediation(d: Diagnostic): StructuredDiagnostic {
  return { ...d, remediation: REMEDIATION[d.code] ?? 'Check that the source compiles with solc, then retry.' };
}

/** Oldest compiler line whose syntax this analysis supports. */
export const MIN_SUPPORTED_COMPILER = { major: 0, minor: 6 };

/** The raw `pragma solidity` constraint, or null when the file has none. */
export function pragmaOf(masked: string): string | null {
  return /\bpragma\s+solidity\s+([^;]+);/.exec(masked)?.[1].trim() ?? null;
}

/** Diagnostic for a pragma whose lowest version is older than the supported range. */
export function compilerDiagnostic(pragma: string | null): StructuredDiagnostic | null {
  const m = pragma ? /(\d+)\.(\d+)(?:\.\d+)?/.exec(pragma) : null;
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major > MIN_SUPPORTED_COMPILER.major || minor >= MIN_SUPPORTED_COMPILER.minor) return null;
  return withRemediation({
    level: 'warning',
    code: 'unsupported-compiler',
    message: `pragma solidity ${pragma} is older than 0.6.0; inheritance results may be wrong.`,
  });
}

export interface DeclarationLocation {
  contract: string;
  offset: number;
  line: number;
  column: number;
}

export interface DeclarationOrigin extends DeclarationLocation {
  kind: 'function' | 'modifier' | 'state-variable';
  name: string;
  /** `name(type,type)` for functions, the bare name otherwise. */
  signature: string;
  /** True when the effective declaration comes from a base rather than the contract itself. */
  inherited: boolean;
  /** Definitions hidden by this one, nearest base first. */
  overrides: DeclarationLocation[];
}

export interface ContractDeclarations {
  contract: string;
  /** Bases that are not defined in the analyzed source. */
  unresolvedBases: string[];
  declarations: DeclarationOrigin[];
}

export interface DeclarationMap {
  unit: string;
  compiler: string | null;
  contracts: ContractDeclarations[];
  diagnostics: StructuredDiagnostic[];
}

/** Maps inherited declarations to their original source locations. Never throws. */
export function mapInheritedDeclarations(input: unknown, unit = '<memory>'): DeclarationMap {
  const prepared = prepareSource(input);
  if (!prepared.ok) {
    return { unit, compiler: null, contracts: [], diagnostics: prepared.diagnostics.map(withRemediation) };
  }
  const { source, masked } = prepared.prepared;
  const diagnostics: Diagnostic[] = [...prepared.diagnostics];
  const compiler = pragmaOf(masked);
  const unsupported = compilerDiagnostic(compiler);

  const model = buildSourceModel(masked, source, diagnostics);
  const where = (contract: string, offset: number): DeclarationLocation => {
    const { line, column } = lineColumn(source, offset);
    return { contract, offset, line, column };
  };

  const contracts: ContractDeclarations[] = [];
  for (const cm of model.contracts.values()) {
    const name = cm.contract.name;
    const declarations: DeclarationOrigin[] = [];

    for (const fn of cm.functions) {
      if (fn.kind !== 'function' || !fn.contract) continue;
      const signature = signatureOf(fn);
      const overrides = hiddenBy(cm, (l) => (cm.own.get(l) ?? []).filter((f) => signatureOf(f) === signature)).map((f) =>
        where(f.contract ?? '', f.offset),
      );
      declarations.push({
        kind: 'function',
        name: fn.name,
        signature,
        inherited: fn.contract !== name,
        overrides: overrides.filter((o) => o.contract !== fn.contract),
        ...where(fn.contract, fn.offset),
      });
    }

    for (const [modName, mod] of cm.modifiers) {
      if (!mod.contract) continue;
      const overrides = hiddenBy(cm, (l) =>
        model.allFunctions.filter((f) => f.kind === 'modifier' && f.name === modName && f.contract === l),
      ).map((f) => where(f.contract ?? '', f.offset));
      declarations.push({
        kind: 'modifier',
        name: modName,
        signature: modName,
        inherited: mod.contract !== name,
        overrides: overrides.filter((o) => o.contract !== mod.contract),
        ...where(mod.contract, mod.offset),
      });
    }

    for (const v of cm.stateVars) {
      declarations.push({
        kind: 'state-variable',
        name: v.name,
        signature: v.name,
        inherited: v.contract !== name,
        overrides: [],
        ...where(v.contract, v.offset),
      });
    }

    declarations.sort((a, b) => a.offset - b.offset || (a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0));
    for (const base of cm.unresolvedBases) {
      diagnostics.push({
        level: 'warning',
        code: 'unresolved-base',
        message: `${name}: base ${base} is not defined in ${unit}; its declarations are not mapped.`,
      });
    }
    contracts.push({ contract: name, unresolvedBases: [...cm.unresolvedBases], declarations });
  }

  const structured = diagnostics.map(withRemediation);
  if (unsupported) structured.push(unsupported);
  return { unit, compiler, contracts, diagnostics: structured };
}

/** Definitions in the linearization that the effective one hides, nearest base first. */
function hiddenBy<T>(cm: ContractModel, pick: (contract: string) => T[]): T[] {
  const out: T[] = [];
  for (const l of cm.linearization) out.push(...pick(l.name));
  return out.slice(1);
}
