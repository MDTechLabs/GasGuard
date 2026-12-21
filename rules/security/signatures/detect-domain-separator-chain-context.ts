/**
 * GG-DOMAIN-001: Detect signature domain separators that omit chain context.
 *
 * For every EIP-712 domain separator construction the rule checks whether the
 * domain binds to a chain identifier. A domain separator without chainId lets
 * signatures replay across chains (forks, L1/L2 pairs, or different deployments).
 *
 * The rule flags:
 *  - EIP712Domain type strings that omit chainId
 * *  - DOMAIN_SEPARATOR / domainSeparator values that do not incorporate block.chainid
 *  - Custom domain hashes that include address(this) but not block.chainid
 *
 * Supported: Solidity 0.8.x, single file.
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

export const RULE_ID = 'GG-DOMAIN-001';

export const LIMITATIONS = [
  'Only domain separators built in the same file are analyzed; inherited or library domains are not followed.',
  'The chainId detection is textual: dynamically computed chain ids are not recognised.',
  'Single-chain deployments that intentionally omit chainId are still reported (they are still cross-chain replayable).',
];

const DOMAIN_TYPE_RE = /EIP712Domain\s*\(([^)]*)\)/g;
const DOMAIN_SEP_RE = /(?:DOMAIN_SEPARATOR|domainSeparator)\b/;
const CHAIN_RE = /block\.chainid|\bchainid\s*\(\s*\)|\bchain_?id\b|\bCHAIN_ID\b/i;
const DOMAIN_HASH_RE = /keccak256\s*\([^)]*\)/g;

export function detectDomainSeparatorChainContext(input: unknown): RuleResult {
  const prep = prepareSource(input);
  if (!prep.ok) return { ruleId: RULE_ID, analyzed: false, findings: [], diagnostics: prep.diagnostics };
  const { source, masked } = prep.prepared;
  const diagnostics: Diagnostic[] = [...prep.diagnostics];
  const findings: SecurityFinding[] = [];

  try {
    const contracts = extractContracts(masked, diagnostics);
    const functions = extractFunctions(masked, source, contracts, diagnostics);

    // Check EIP712Domain type strings for missing chainId
    for (const m of source.matchAll(DOMAIN_TYPE_RE)) {
      const fields = m[1];
      const offset = m.index;
      const missingChain = !/\bchainId\b/.test(fields);
      const missingContract = !/\bverifyingContract\b/.test(fields);

      if (missingChain) {
        findings.push(
          makeFinding(source, offset, {
            ruleId: RULE_ID,
            contract: '',
            function: '',
            kind: 'domain-omits-chain-id',
            severity: missingContract ? 'high' : 'medium',
            confidence: 'high',
            message: `EIP712Domain type string omits chainId, so signatures are not bound to any chain and can be replayed across chains.`,
            severityRationale: 'Without chainId, the same signature is valid on every chain that has the same contract and signer format.',
            confidenceEvidence: [`EIP712Domain(${fields.replace(/\s+/g, ' ')})`, 'no chainId field in type string'],
            remediation: 'Declare EIP712Domain(string name,string version,uint256 chainId,address verifyingContract) and include chainId in the domain separator hash.',
            details: { typeString: m[0], missing: ['chainId', ...(missingContract ? ['verifyingContract'] : [])] },
          }),
        );
      } else if (missingContract) {
        findings.push(
          makeFinding(source, offset, {
            ruleId: RULE_ID,
            contract: '',
            function: '',
            kind: 'domain-omits-verifying-contract',
            severity: 'medium',
            confidence: 'high',
            message: `EIP712Domain type string omits verifyingContract, so signatures are not bound to any contract and can be replayed across contracts.`,
            severityRationale: 'Without verifyingContract, the same signature is valid on every contract that uses the same domain format.',
            confidenceEvidence: [`EIP712Domain(${fields.replace(/\s+/g, ' ')})`, 'no verifyingContract field in type string'],
            remediation: 'Include verifyingContract (address(this)) in the EIP712Domain type and domain separator hash.',
            details: { typeString: m[0], missing: ['verifyingContract'] },
          }),
        );
      }
    }

    // Check domain separator constructions for missing chain context
    for (const fn of functions) {
      if (fn.kind !== 'function' || !fn.hasBody) continue;
      const stmts = statementsOf(fn, source);
      const base = { ruleId: RULE_ID, contract: fn.contract, function: fn.name };

      for (const st of stmts) {
        if (!DOMAIN_SEP_RE.test(st.text) && !DOMAIN_HASH_RE.test(st.text)) continue;

        const hasChain = CHAIN_RE.test(st.text);
        const hasContract = /address\s*\(\s*this\s*\)|\bverifyingContract\b/.test(st.text);

        if (!hasChain) {
          findings.push(
            makeFinding(source, st.offset, {
              ...base,
              kind: 'domain-omits-chain-context',
              severity: hasContract ? 'medium' : 'high',
              confidence: 'medium',
              message: `Domain separator in ${fn.name}() does not incorporate block.chainid, so signatures can be replayed across chains.`,
              severityRationale: hasContract
                ? 'The domain is bound to this contract but not to a chain; replayable on forks or other deployments of the same contract.'
                : 'The domain is bound to neither chain nor contract; replayable across both.',
              confidenceEvidence: [st.text, 'no block.chainid or chainId reference found'],
              remediation: 'Include block.chainid (or chainid()) in the domain separator construction.',
              details: { statement: st.text, hasContractBinding: hasContract },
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
