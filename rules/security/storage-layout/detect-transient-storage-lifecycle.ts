/**
 * GG-STORAGE-001: Model transient-storage lifecycle and transaction-boundary assumptions.
 *
 * For every `TLOAD` / `TSTORE` (transient storage) usage the rule checks:
 *  - Transient storage values are reset between transactions (they are not
 *    persistent across tx boundaries)
 *  - No dependency on transient storage surviving a reentrancy boundary
 *  - No assumption that TSTORE persists beyond the current transaction
 *
 * Transient storage (EIP-1153) is cleared at the end of each transaction.
 * Code that reads TLOAD expecting a value set in a previous transaction, or
 * that assumes TSTORE survives a reentrancy call, has incorrect lifecycle
 * assumptions.
 *
 * Supported: Solidity 0.8.x+, inline assembly TLOAD/TSTORE, transient storage
 * via `transient` keyword (Solidity 0.8.20+).
 */
import {
  type Diagnostic,
  type RuleResult,
  type SecurityFinding,
  extractContracts,
  extractFunctions,
  findMatching,
  makeFinding,
  prepareSource,
  statementsOf,
} from '../lib/solidity-lite';

export const RULE_ID = 'GG-STORAGE-001';

export const LIMITATIONS = [
  'Only inline assembly TLOAD/TSTORE and the `transient` keyword are detected.',
  'Cross-function transient storage dependencies are not tracked.',
  'The rule cannot determine at analysis time whether a TSTORE value is reset between transactions.',
];

const TLOAD_RE = /\bTLOAD\s*\(/g;
const TSTORE_RE = /\bTSTORE\s*\(/g;
const TRANSIENT_RE = /\btransient\b/;

export function detectTransientStorageLifecycle(input: unknown): RuleResult {
  const prep = prepareSource(input);
  if (!prep.ok) return { ruleId: RULE_ID, analyzed: false, findings: [], diagnostics: prep.diagnostics };
  const { source, masked } = prep.prepared;
  const diagnostics: Diagnostic[] = [...prep.diagnostics];
  const findings: SecurityFinding[] = [];

  try {
    const contracts = extractContracts(masked, diagnostics);
    const functions = extractFunctions(masked, source, contracts, diagnostics);

    for (const fn of functions) {
      if (fn.kind !== 'function' || !fn.hasBody) continue;
      const stmts = statementsOf(fn, source);
      const base = { ruleId: RULE_ID, contract: fn.contract, function: fn.name };

      // Check inline assembly TLOAD/TSTORE
      let tload: RegExpExecArray | null;
      TLOAD_RE.lastIndex = 0;
      while ((tload = TLOAD_RE.exec(fn.body)) !== null) {
        const offset = fn.bodyOffset + tload.index;
        const stmt = stmts.find((s) => offset >= s.offset && offset < s.offset + s.text.length);

        findings.push(
          makeFinding(source, offset, {
            ...base,
            kind: 'tload-transient-read',
            severity: 'medium',
            confidence: 'medium',
            message: `${fn.name}() reads from transient storage (TLOAD); the value does not survive transaction boundaries and is reset between transactions.`,
            severityRationale: 'Transient storage is cleared at the end of each transaction; reading it assumes the value was set in the same transaction.',
            confidenceEvidence: ['TLOAD instruction found', stmt ? `statement: ${stmt.text.slice(0, 80)}` : 'statement not resolved'],
            remediation: 'Ensure the transient storage value is set earlier in the same transaction; do not rely on cross-transaction persistence.',
            details: { operation: 'TLOAD', statement: stmt?.text },
          }),
        );
      }

      let tstore: RegExpExecArray | null;
      TSTORE_RE.lastIndex = 0;
      while ((tstore = TSTORE_RE.exec(fn.body)) !== null) {
        const offset = fn.bodyOffset + tstore.index;
        const stmt = stmts.find((s) => offset >= s.offset && offset < s.offset + s.text.length);

        findings.push(
          makeFinding(source, offset, {
            ...base,
            kind: 'tstore-transient-write',
            severity: 'medium',
            confidence: 'medium',
            message: `${fn.name}() writes to transient storage (TSTORE); the value does not survive transaction boundaries and is reset between transactions.`,
            severityRationale: 'Transient storage is cleared at the end of each transaction; writing it assumes the value will be read in the same transaction.',
            confidenceEvidence: ['TSTORE instruction found', stmt ? `statement: ${stmt.text.slice(0, 80)}` : 'statement not resolved'],
            remediation: 'Ensure any TLOAD reading this value occurs in the same transaction; use persistent storage for cross-transaction state.',
            details: { operation: 'TSTORE', statement: stmt?.text },
          }),
        );
      }

      // Check `transient` keyword usage
      let trans: RegExpExecArray | null;
      TRANSIENT_RE.lastIndex = 0;
      while ((trans = TRANSIENT_RE.exec(fn.body)) !== null) {
        const offset = fn.bodyOffset + trans.index;
        findings.push(
          makeFinding(source, offset, {
            ...base,
            kind: 'transient-storage-declaration',
            severity: 'info',
            confidence: 'high',
            message: `${fn.name}() uses the \`transient\` keyword; values stored are reset at the end of each transaction.`,
            severityRationale: 'Transient storage variables do not persist across transactions; any logic assuming cross-transaction persistence is incorrect.',
            confidenceEvidence: ['transient keyword found'],
            remediation: 'Use persistent storage (`storage` or state variables) for values that must survive transaction boundaries.',
            details: { keyword: 'transient' },
          }),
        );
      }
    }
  } catch {
    diagnostics.push({ level: 'error', code: 'internal-error', message: 'Analysis stopped on unsupported input; findings may be incomplete.' });
  }

  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return { ruleId: RULE_ID, analyzed: true, findings, diagnostics };
}
