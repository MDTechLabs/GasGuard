/**
 * GG-EIP712-001: EIP-712 type hash inconsistent with encoded fields.
 *
 * For every `keccak256("TypeName(field1,field2,...)")` type-hash literal the rule
 * checks whether the corresponding `abi.encode(...)` / `abi.encodePacked(...)`
 * call in the same function uses the same fields in the same order. A mismatch
 * means the signed digest does not cover the fields the type hash claims, so an
 * attacker can reorder or substitute fields without changing the digest.
 *
 * Also flags `keccak256("...")` used directly as a digest input without an
 * accompanying `abi.encode` whose field list matches the type string.
 *
 * Supported: Solidity 0.8.x, single file, type hash and encode call in the
 * same function.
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
  splitTopLevel,
  statementsOf,
} from '../lib/solidity-lite';

export const RULE_ID = 'GG-EIP712-001';

export const LIMITATIONS = [
  'Only type-hash literals in the same function as the abi.encode call are compared.',
  'Type hashes built via assembly, libraries, or inheritance are not followed.',
  'The field-name parsing is textual: whitespace and comments inside the type string are not normalised.',
];

const TYPE_HASH_RE = /keccak256\s*\(\s*"([^"]+)"\s*\)/g;
const ENCODE_RE = /abi\.(?:encode|encodePacked)\s*\(/g;
const FIELD_RE = /([A-Za-z_$][\w$]*)\s*(?:,|\))/g;

function parseTypeFields(typeString: string): string[] {
  const fields: string[] = [];
  // Strip the contract name prefix (everything before the first '(')
  const paren = typeString.indexOf('(');
  const inner = paren < 0 ? typeString : typeString.slice(paren + 1, typeString.lastIndexOf(')'));
  let m: RegExpExecArray | null;
  FIELD_RE.lastIndex = 0;
  while ((m = FIELD_RE.exec(inner)) !== null) {
    fields.push(m[1]);
  }
  return fields;
}

function parseEncodeArgs(argsText: string): string[] {
  const args: string[] = [];
  const top = splitTopLevel(argsText);
  for (const a of top) {
    const t = a.trim();
    if (!t) continue;
    // Extract a bare identifier from more complex expressions
    const id = t.match(/^[A-Za-z_$][\w$]*$/);
    if (id) args.push(id[0]);
  }
  return args;
}

export function detectEip712TypeHashMismatch(input: unknown): RuleResult {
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

      // Collect all type-hash literals in this function
      const typeHashes: { offset: number; typeString: string; fields: string[] }[] = [];
      let th: RegExpExecArray | null;
      TYPE_HASH_RE.lastIndex = 0;
      while ((th = TYPE_HASH_RE.exec(fn.body)) !== null) {
        const typeString = th[1];
        const fields = parseTypeFields(typeString);
        typeHashes.push({ offset: fn.bodyOffset + th.index, typeString, fields });
      }

      // Collect all abi.encode calls with their argument identifiers
      const encodes: { offset: number; args: string[] }[] = [];
      let enc: RegExpExecArray | null;
      ENCODE_RE.lastIndex = 0;
      while ((enc = ENCODE_RE.exec(fn.body)) !== null) {
        const open = enc.index + enc[0].length - 1;
        const close = findMatching(fn.body, open, '(', ')');
        if (close === -1) continue;
        const argsText = fn.body.slice(open + 1, close);
        const args = parseEncodeArgs(argsText);
        encodes.push({ offset: fn.bodyOffset + enc.index, args });
      }

      // For each type hash, check if there is a matching encode call
      for (const thEntry of typeHashes) {
        // Check if any encode call uses the same fields in the same order
        const matchingEncode = encodes.find((e) => {
          if (e.args.length !== thEntry.fields.length) return false;
          return e.args.every((a, i) => a === thEntry.fields[i]);
        });

        if (!matchingEncode) {
          findings.push(
            makeFinding(source, thEntry.offset, {
              ...base,
              kind: 'eip712-type-hash-mismatch',
              severity: 'high',
              confidence: 'medium',
              message: `EIP-712 type hash "${thEntry.typeString}" has no matching abi.encode call with fields [${thEntry.fields.join(', ')}] in ${fn.name}().`,
              severityRationale: 'The signed digest may not cover the fields the type hash claims, enabling field reordering or substitution attacks.',
              confidenceEvidence: [
                `type hash: keccak256("${thEntry.typeString}")`,
                `encode calls found: ${encodes.length}`,
                `no encode call matches field order: ${thEntry.fields.join(', ')}`,
              ],
              remediation: 'Ensure the abi.encode call uses exactly the fields listed in the type hash string, in the same order.',
              details: { typeString: thEntry.typeString, expectedFields: thEntry.fields },
            }),
          );
        }
      }

      // For each encode call, check if there is a matching type hash
      for (const encEntry of encodes) {
        const matchingHash = typeHashes.find((t) => {
          if (t.fields.length !== encEntry.args.length) return false;
          return t.fields.every((f, i) => f === encEntry.args[i]);
        });

        if (!matchingHash && encEntry.args.length > 0) {
          findings.push(
            makeFinding(source, encEntry.offset, {
              ...base,
              kind: 'eip712-missing-type-hash',
              severity: 'medium',
              confidence: 'medium',
              message: `abi.encode call in ${fn.name}() has no matching EIP-712 type hash literal for fields [${encEntry.args.join(', ')}].`,
              severityRationale: 'Without a matching type hash, the digest construction cannot be verified against a canonical type definition.',
              confidenceEvidence: [
                `encode fields: ${encEntry.args.join(', ')}`,
                `type hash literals found: ${typeHashes.length}`,
                'no type hash matches this field set and order',
              ],
              remediation: 'Add a matching keccak256("TypeName(field1,field2,...)") type hash literal for the encoded fields.',
              details: { encodedFields: encEntry.args },
            }),
          );
        }
      }
    }
  } catch {
    diagnostics.push({ level: 'error', code: 'internal-error', message: 'Analysis stopped on unsupported input; findings may be incomplete.' });
  }

  findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  return { ruleId: RULE_ID, analyzed: true, findings, diagnostics };
}
