/**
 * solidity-dispatch — models which function body a call can reach when functions are `virtual`
 * and overridden in derived contracts, and says how sure it is.
 *
 * `resolveDispatch` looks at one function of one contract and returns:
 * - `exact`: one body can run. The function is not `virtual`, or it is `virtual` and no contract
 *   in the analyzed source overrides it.
 * - `possible`: the function is `virtual` and derived contracts in the source override it, so the
 *   body that runs depends on the deployed contract. Every candidate is listed, the declared
 *   function first and the overriding ones after it, sorted by contract name.
 * - `unknown`: the contract or function is not in the source, or the function can only come from
 *   a base that is not in the source. No target is invented.
 *
 * Every result carries `reasons` so a reviewer can see why the answer is not exact. Derived
 * contracts outside the analyzed source are never visible, which is stated in the reasons of a
 * virtual function that nothing in the source overrides.
 */
import { SolFunction } from './solidity-lite';
import { SourceModel, signatureOf } from './solidity-inheritance';

export type DispatchCertainty = 'exact' | 'possible' | 'unknown';

export interface DispatchTarget {
  contract: string;
  signature: string;
  offset: number;
  line: number;
}

export interface DispatchResolution {
  contract: string;
  signature: string;
  certainty: DispatchCertainty;
  targets: DispatchTarget[];
  reasons: string[];
}

const isVirtual = (fn: SolFunction) => /\bvirtual\b/.test(fn.header);

function targetOf(fn: SolFunction): DispatchTarget {
  return { contract: fn.contract ?? '', signature: signatureOf(fn), offset: fn.offset, line: fn.line };
}

/** Resolves a call to `signature` (for example `transfer(address,uint256)`) on `contractName`. */
export function resolveDispatch(source: SourceModel, contractName: string, signature: string): DispatchResolution {
  const base = { contract: contractName, signature };
  const model = source.contracts.get(contractName);
  if (!model) {
    return { ...base, certainty: 'unknown', targets: [], reasons: ['contract-not-in-source'] };
  }

  const declared = model.functions.find((f) => f.kind === 'function' && signatureOf(f) === signature);
  if (!declared) {
    const reason = model.unresolvedBases.length > 0 ? 'defined-only-in-unresolved-base' : 'no-such-function';
    return { ...base, certainty: 'unknown', targets: [], reasons: [reason, ...model.unresolvedBases.map((b) => `unresolved-base:${b}`)] };
  }

  if (!isVirtual(declared)) {
    return { ...base, certainty: 'exact', targets: [targetOf(declared)], reasons: ['not-virtual'] };
  }

  const overriders = new Map<string, SolFunction>();
  for (const derived of source.contracts.values()) {
    if (derived.contract.name === contractName) continue;
    if (!derived.linearization.some((c) => c.name === contractName)) continue;
    const effective = derived.functions.find((f) => f.kind === 'function' && signatureOf(f) === signature);
    if (effective && effective !== declared && effective.contract) overriders.set(`${effective.contract}@${effective.offset}`, effective);
  }
  if (overriders.size === 0) {
    return {
      ...base,
      certainty: 'exact',
      targets: [targetOf(declared)],
      reasons: ['virtual-without-override-in-source', 'derived-contracts-outside-source-not-visible'],
    };
  }

  const sorted = [...overriders.values()].sort((a, b) => ((a.contract ?? '') < (b.contract ?? '') ? -1 : (a.contract ?? '') > (b.contract ?? '') ? 1 : a.offset - b.offset));
  return {
    ...base,
    certainty: 'possible',
    targets: [targetOf(declared), ...sorted.map(targetOf)],
    reasons: ['virtual-overridden-in-derived-contracts', ...sorted.map((f) => `override:${f.contract}`)],
  };
}
