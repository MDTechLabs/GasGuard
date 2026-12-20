/**
 * solidity-interfaces — resolves which contracts implement which interfaces when the interface
 * and its implementers live in different source units (for example a dependency or a vendored
 * package next to the project's own files).
 *
 * Contracts are matched by name across every unit that is passed in. Imports and remappings are
 * not read or executed. A name that is declared in more than one unit is ambiguous and is not
 * resolved. A contract with a base that is defined in none of the units is reported with
 * `uncertain: true`, because the missing base could provide the functions it appears to lack.
 * Output is sorted by unit path, contract and interface name, so it is deterministic.
 */
import { Diagnostic, SolContract, SolFunction, extractContracts, extractFunctions, prepareSource } from './solidity-lite';
import { signatureOf } from './solidity-inheritance';
import { StructuredDiagnostic, withRemediation } from './solidity-declarations';

export interface SourceUnit {
  /** Path or identifier used in results, for example `lib/token/IToken.sol`. */
  path: string;
  source: string;
}

export interface InterfaceImplementation {
  interface: string;
  interfaceUnit: string;
  implementer: string;
  unit: string;
  /** Interface function signatures the implementer provides, with where they are defined. */
  implemented: { signature: string; contract: string; unit: string }[];
  /** Interface function signatures nothing in the known hierarchy defines. */
  missing: string[];
  /** True when the implementer has no missing functions. */
  complete: boolean;
  /** True when a base outside the analyzed units could change the answer. */
  uncertain: boolean;
}

export interface InterfaceResolution {
  implementations: InterfaceImplementation[];
  diagnostics: StructuredDiagnostic[];
}

interface Entry {
  unit: string;
  contract: SolContract;
  functions: SolFunction[];
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Resolves interface implementations across source units. Never throws. */
export function resolveInterfaceImplementations(units: unknown): InterfaceResolution {
  const diagnostics: Diagnostic[] = [];
  if (!Array.isArray(units) || units.length === 0) {
    const empty: Diagnostic = { level: 'error', code: 'empty-input', message: 'No source units were provided.' };
    return { implementations: [], diagnostics: [withRemediation(empty)] };
  }

  const registry = new Map<string, Entry[]>();
  for (const unit of units as SourceUnit[]) {
    const path = typeof unit?.path === 'string' ? unit.path : '<unnamed>';
    const prepared = prepareSource(unit?.source);
    if (!prepared.ok) {
      for (const d of prepared.diagnostics) diagnostics.push({ ...d, message: `${path}: ${d.message}` });
      continue;
    }
    for (const d of prepared.diagnostics) diagnostics.push({ ...d, message: `${path}: ${d.message}` });
    const { source, masked } = prepared.prepared;
    const contracts = extractContracts(masked, diagnostics);
    const functions = extractFunctions(masked, source, contracts, diagnostics);
    for (const contract of contracts) {
      const list = registry.get(contract.name) ?? [];
      list.push({ unit: path, contract, functions: functions.filter((f) => f.contract === contract.name && f.kind === 'function') });
      registry.set(contract.name, list);
    }
  }

  const ambiguous = new Set<string>();
  for (const [name, list] of registry) {
    if (list.length > 1) {
      ambiguous.add(name);
      diagnostics.push({
        level: 'warning',
        code: 'ambiguous-contract-name',
        message: `${name} is declared in ${list.map((e) => e.unit).sort(byText).join(', ')}; it is not resolved.`,
      });
    }
  }

  /** Transitive bases of a contract in the order they are found, and whether any is unknown. */
  const ancestors = (entry: Entry): { found: Entry[]; unknown: string[] } => {
    const found: Entry[] = [];
    const unknown: string[] = [];
    const seen = new Set<string>([entry.contract.name]);
    const walk = (e: Entry) => {
      for (const base of e.contract.bases) {
        if (seen.has(base)) continue;
        seen.add(base);
        const list = registry.get(base);
        if (!list || ambiguous.has(base)) {
          unknown.push(base);
          continue;
        }
        found.push(list[0]);
        walk(list[0]);
      }
    };
    walk(entry);
    return { found, unknown };
  };

  const implementations: InterfaceImplementation[] = [];
  const reported = new Set<string>();
  const entries = [...registry.values()].flat().sort((a, b) => byText(a.unit, b.unit) || byText(a.contract.name, b.contract.name));
  for (const entry of entries) {
    if (entry.contract.kind === 'interface' || ambiguous.has(entry.contract.name)) continue;
    const { found, unknown } = ancestors(entry);
    for (const base of unknown) {
      const key = `${entry.unit}|${entry.contract.name}|${base}`;
      if (reported.has(key)) continue;
      reported.add(key);
      diagnostics.push({
        level: 'warning',
        code: 'unresolved-base',
        message: `${entry.unit}: ${entry.contract.name} inherits ${base}, which no analyzed unit defines.`,
      });
    }
    const provided = new Map<string, { signature: string; contract: string; unit: string }>();
    for (const e of [entry, ...found]) {
      if (e.contract.kind === 'interface') continue;
      for (const f of e.functions) {
        const signature = signatureOf(f);
        if (!provided.has(signature)) provided.set(signature, { signature, contract: e.contract.name, unit: e.unit });
      }
    }
    for (const iface of found.filter((e) => e.contract.kind === 'interface').sort((a, b) => byText(a.contract.name, b.contract.name))) {
      const required = new Set<string>();
      for (const e of [iface, ...ancestors(iface).found]) {
        if (e.contract.kind !== 'interface') continue;
        for (const f of e.functions) required.add(signatureOf(f));
      }
      const sorted = [...required].sort(byText);
      const implemented = sorted.filter((s) => provided.has(s)).map((s) => provided.get(s)!);
      const missing = sorted.filter((s) => !provided.has(s));
      implementations.push({
        interface: iface.contract.name,
        interfaceUnit: iface.unit,
        implementer: entry.contract.name,
        unit: entry.unit,
        implemented,
        missing,
        complete: missing.length === 0,
        uncertain: unknown.length > 0,
      });
    }
  }

  return { implementations, diagnostics: diagnostics.map(withRemediation) };
}
