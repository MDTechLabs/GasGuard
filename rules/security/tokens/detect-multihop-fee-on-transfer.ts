/**
 * GG-TOKEN-FEE-002 — Multi-hop swap accounting that assumes no hop charges a transfer fee (#1501).
 *
 * `GG-TOKEN-FEE-001` covers a single inflow. This rule covers routes through several pools, where a
 * fee-on-transfer (deflationary, taxed or hook-taxing) token anywhere on the path makes the amounts
 * the router or pair math reports differ from what actually moves:
 *  - `credited-router-output`: the `amounts` array returned by a strict router swap
 *    (`swapExactTokensForTokens`, `swapTokensForExactTokens`, the ETH variants) or a
 *    `getAmountsOut` / `getAmountsIn` quote is written to state, minted or forwarded although the
 *    recipient received less than the reported last amount (high for a per-account credit or a mint,
 *    medium for an aggregate counter or a forward);
 *  - `chained-hop-amount`: a loop over hops feeds the computed output of one hop
 *    (`getAmountOut`, `quote`, `amounts[i + 1]`) into the next hop's transfer or swap without
 *    reading a balance inside the loop, so every taxed hop compounds the error or reverts (medium);
 *  - `strict-router-multihop`: a strict router swap takes a multi-hop or caller-supplied path and the
 *    function never measures balances; a taxed intermediate token fails the pair's invariant check and
 *    the route reverts (denial of service, low).
 *
 * Recognized as safe, and not reported:
 *  - the `...SupportingFeeOnTransferTokens` router variants (they return nothing and are measured by
 *    the caller; whether that measurement is right is `GG-TOKEN-DELTA-001`'s job);
 *  - functions that read `balanceOf(address(this))` (or of the recipient) at least twice;
 *  - a fixed two-element path (`new address[](2)`): single-hop routes are `GG-TOKEN-FEE-001`'s scope;
 *  - an explicit exclusion in or just above the contract: `@custom:no-fee-on-transfer`,
 *    `gasguard-no-fot`, or a comment such as "fee-on-transfer tokens are not supported".
 *
 * Never treated as safe, but reported as limitations instead of findings: bases that are not in the
 * analyzed source, swaps hidden behind internal helpers that are not defined in the source, and
 * library-style calls (`SwapLib.swap(...)`) whose bodies are not visible.
 *
 * Supported: Solidity 0.6 - 0.8.x, single source string, Uniswap V2 style router and pair semantics.
 * Token behavior is not visible, so every finding is a prompt to verify the tokens on the path.
 * No project scripts or configuration are executed. See docs/rules/token-multihop-fee-on-transfer.md.
 */
import { Diagnostic, RuleResult, SecurityFinding, SolFunction, findMatching, lineColumn, makeFinding, prepareSource, splitTopLevel, statementsOf } from '../lib/solidity-lite';
import { buildSourceModel } from '../lib/solidity-inheritance';
import { findTokenCalls, isSelf, localDefs, words } from './token-calls';

export const RULE_ID = 'GG-TOKEN-FEE-002';

export type MultiHopKind = 'credited-router-output' | 'chained-hop-amount' | 'strict-router-multihop';

export interface RouterCall {
  contract: string;
  function: string;
  line: number;
  method: string;
  path: string;
  /** `multi-hop` (known > 2 tokens), `caller-supplied` (parameter or unknown length) or `single-hop`. */
  route: 'multi-hop' | 'caller-supplied' | 'single-hop';
  status: 'measured' | 'excluded' | 'supporting-variant' | 'single-hop' | 'flagged' | 'unused';
}

export interface MultiHopResult extends RuleResult {
  routerCalls: RouterCall[];
  limitations: string[];
}

/** Strict router swaps and the index of their `path` argument. */
const STRICT_SWAPS: Record<string, number> = {
  swapExactTokensForTokens: 2,
  swapTokensForExactTokens: 2,
  swapExactTokensForETH: 2,
  swapTokensForExactETH: 2,
  swapExactETHForTokens: 1,
  swapETHForExactTokens: 1,
};
const QUOTES: Record<string, number> = { getAmountsOut: 1, getAmountsIn: 1 };

const ROUTER_CALL_RE = /([A-Za-z_$][\w$]*(?:\s*\((?:[^()]|\([^()]*\))*\))?)\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:\{[^}]*\})?\s*\(/g;
const EXCLUSION_TEXT = /@custom:no-fee-on-transfer|gasguard-no-fot|(?:fee|tax)[- ]on[- ]transfer[^\n.]{0,60}(?:not supported|unsupported|not allowed|disallowed|excluded|incompatible)|(?:no|non|not|without)[- ]fee[- ]on[- ]transfer|deflationary[^\n.]{0,40}not supported/i;
const MINT_CALL = /(?<![\w$.])(?:_?mint|_?credit|_?addShares|_?issue)\s*\(([^;]*)\)/;
const FORWARD_CALL = /\.\s*(?:transfer|safeTransfer|deposit|supply|stake|swap\w*|addLiquidity\w*)\s*(?:\{[^}]*\})?\s*\(([^;]*)\)/;
const ASSIGN = /^\s*([A-Za-z_$][\w$]*)((?:\s*(?:\[[^\]]*\]|\.\s*[A-Za-z_$][\w$]*))*)\s*([-+])?=(?!=)\s*([\s\S]*)$/;
const RETURN_CAPTURE = /^(?:[A-Za-z_$][\w$]*(?:\[\])?\s+(?:memory\s+)?)?([A-Za-z_$][\w$]*)\s*=(?!=)/;
const HOP_OUTPUT = /\b(?:getAmountOut|getAmountIn|quote)\s*\(|\bamounts?\w*\s*\[\s*\w+\s*\+\s*1\s*\]/;
const HOP_SINK = /\.\s*(?:transfer|safeTransfer|transferFrom|safeTransferFrom|swap\w*)\s*(?:\{[^}]*\})?\s*\(/;
const LIBRARY_SWAP = /(?<![\w$.])([A-Z][\w$]*)\s*\.\s*(swap\w*|getAmounts?(?:Out|In)\w*)\s*\(/g;
const HELPER_SWAP = /(?<![\w$.])(_[\w$]*[Ss]wap[\w$]*|[a-z][\w$]*Swap[\w$]*)\s*\(/g;

const mentionsAny = (text: string, names: Set<string>) => words(text).some((w) => names.has(w));
const oneLine = (t: string) => t.replace(/\s+/g, ' ').slice(0, 100);

interface FoundCall {
  receiver: string;
  method: string;
  args: string[];
}

function routerCalls(text: string): FoundCall[] {
  const out: FoundCall[] = [];
  ROUTER_CALL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ROUTER_CALL_RE.exec(text)) !== null) {
    const method = m[2];
    if (!(method in STRICT_SWAPS) && !(method in QUOTES) && !/SupportingFeeOnTransferTokens$/.test(method)) continue;
    const open = m.index + m[0].length - 1;
    const close = findMatching(text, open, '(', ')');
    if (close === -1) continue;
    out.push({ receiver: m[1].replace(/\s+/g, ''), method, args: splitTopLevel(text.slice(open + 1, close)).map((a) => a.trim()) });
  }
  return out;
}

/** Number of hops a `path` expression is known to have, from `new address[](N)` in the function. */
function routeOf(path: string, fn: SolFunction, defs: Map<string, string>): RouterCall['route'] {
  const name = path.trim();
  if (fn.params.some((p) => p.name === name)) return 'caller-supplied';
  const rhs = defs.get(name) ?? '';
  const sized = /new\s+address\s*\[\s*\]\s*\(\s*(\d+)\s*\)/.exec(rhs);
  if (!sized) return 'caller-supplied';
  return Number(sized[1]) > 2 ? 'multi-hop' : 'single-hop';
}

export function detectMultiHopFeeOnTransfer(input: unknown): MultiHopResult {
  const prep = prepareSource(input);
  if (!prep.ok) return { ruleId: RULE_ID, analyzed: false, findings: [], diagnostics: prep.diagnostics, routerCalls: [], limitations: [] };
  const { source, masked } = prep.prepared;
  const diagnostics: Diagnostic[] = [...prep.diagnostics];
  const model = buildSourceModel(masked, source, diagnostics);
  const findings: SecurityFinding[] = [];
  const calls: RouterCall[] = [];
  const limitations = new Set<string>();
  const seen = new Set<number>();
  const defined = new Set(model.allFunctions.map((f) => f.name));

  for (const cm of model.contracts.values()) {
    if (cm.contract.kind !== 'contract') continue;
    for (const base of cm.unresolvedBases) {
      limitations.add(`${cm.contract.name} inherits ${base}, which is not in the analyzed source; swap and accounting code there is not analyzed.`);
    }
    const stateNames = new Set(cm.stateVars.filter((v) => !v.constant && !v.immutable).map((v) => v.name));

    for (const fn of cm.functions) {
      if (seen.has(fn.offset) || !fn.hasBody || (fn.kind !== 'function' && fn.kind !== 'receive' && fn.kind !== 'fallback')) continue;
      seen.add(fn.offset);
      const owner = model.contracts.get(fn.contract ?? cm.contract.name)?.contract ?? cm.contract;
      const excluded = EXCLUSION_TEXT.test(source.slice(owner.open, owner.close)) ||
        EXCLUSION_TEXT.test(source.slice(Math.max(0, owner.open - 400), owner.open));
      const statements = statementsOf(fn, source);
      const texts = statements.map((s) => s.text);
      const defs = localDefs(texts, (n) => stateNames.has(n));
      const balanceReads = texts.reduce(
        (n, t) => n + findTokenCalls(t).filter((c) => c.method === 'balanceOf' && c.args.length === 1).length,
        0,
      );
      const measured = balanceReads >= 2;
      const ctx = { contract: fn.contract ?? cm.contract.name, function: fn.name };

      // Boundaries that are never treated as safe.
      for (const re of [LIBRARY_SWAP, HELPER_SWAP]) {
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(fn.body)) !== null) {
          if (re === LIBRARY_SWAP && !model.contracts.has(m[1])) {
            limitations.add(`${ctx.contract}.${fn.name} calls ${m[1]}.${m[2]}, a library that is not in the analyzed source; its hop accounting is not analyzed.`);
          } else if (re === HELPER_SWAP && !defined.has(m[1])) {
            limitations.add(`${ctx.contract}.${fn.name} calls ${m[1]}, which is not defined in the analyzed source; the swap it performs is not analyzed.`);
          }
        }
      }

      // (a) and (b): router swaps and quotes.
      statements.forEach((s, i) => {
        for (const c of routerCalls(s.text)) {
          const supporting = /SupportingFeeOnTransferTokens$/.test(c.method);
          const pathIdx = STRICT_SWAPS[c.method] ?? QUOTES[c.method] ?? (c.method.startsWith('swapExactETH') ? 1 : 2);
          const path = c.args[pathIdx] ?? '';
          const route = routeOf(path, fn, defs);
          const isQuote = c.method in QUOTES;
          const entry: RouterCall = { ...ctx, line: s.line, method: c.method, path, route, status: 'unused' };
          if (!isQuote) calls.push(entry);
          if (supporting) { entry.status = 'supporting-variant'; continue; }
          if (route === 'single-hop') { entry.status = 'single-hop'; continue; }
          if (measured) { entry.status = 'measured'; continue; }
          if (excluded) { entry.status = 'excluded'; continue; }

          const capture = RETURN_CAPTURE.exec(s.text);
          const evidence = [
            `${isQuote ? 'quote' : 'router swap'}: ${c.receiver}.${c.method}(…) at line ${s.line}`,
            `path: ${path || '(not found)'} (${route})`,
            `balanceOf reads in the function: ${balanceReads}`,
          ];
          let credited = false;
          if (capture) {
            const names = new Set([capture[1]]);
            for (let j = i + 1; j < statements.length && !credited; j++) {
              const t = statements[j].text;
              const a = ASSIGN.exec(t);
              const stateWrite = a && a[3] !== '-' && stateNames.has(a[1]) && mentionsAny(a[4], names);
              const mint = MINT_CALL.exec(t);
              const minted = mint && mentionsAny(mint[1], names);
              const fwd = FORWARD_CALL.exec(t);
              const forwarded = !stateWrite && !minted && fwd && mentionsAny(fwd[1], names);
              if (!stateWrite && !minted && !forwarded) {
                const alias = /^(?:[A-Za-z_$][\w$]*\s+)?([A-Za-z_$][\w$]*)\s*=(?!=)\s*([\s\S]+)$/.exec(t);
                if (alias && !stateNames.has(alias[1]) && mentionsAny(alias[2], names)) names.add(alias[1]);
                continue;
              }
              const strong = Boolean(minted) || Boolean(a && /\[/.test(a[2]));
              const severity = stateWrite || minted ? (strong ? 'high' : 'medium') : 'medium';
              findings.push(makeFinding(source, statements[j].offset, {
                ruleId: RULE_ID, kind: 'credited-router-output', severity, confidence: route === 'multi-hop' ? 'medium' : 'low', ...ctx,
                message: `${fn.name} ${forwarded ? 'forwards' : stateWrite ? 'credits' : 'mints'} the ${isQuote ? 'quoted' : 'router-reported'} output of ${c.method} over ${path || 'a path'}; a fee-on-transfer token on the route delivers less than the reported last amount.`,
                severityRationale: forwarded
                  ? 'Forwarding the reported amount reverts or pays out pooled funds when the route was taxed; severity medium.'
                  : strong
                    ? 'Per-account balances or shares are credited for output the contract never received; severity high.'
                    : 'An aggregate counter drifts above the real balance; severity medium.',
                confidenceEvidence: [...evidence, `use: ${oneLine(t)} at line ${statements[j].line}`],
                remediation: 'Measure the output token balance of the recipient before and after the swap, use the ...SupportingFeeOnTransferTokens router variant, and credit the measured difference.',
                details: { method: c.method, path, route, sourceLine: s.line, useLine: statements[j].line, quote: isQuote },
              }));
              credited = true;
              entry.status = 'flagged';
            }
          }
          if (!credited && !isQuote && route !== 'single-hop') {
            findings.push(makeFinding(source, s.offset, {
              ruleId: RULE_ID, kind: 'strict-router-multihop', severity: 'low', confidence: 'low', ...ctx,
              message: `${fn.name} calls ${c.method} with a ${route} path ${path || ''}; a fee-on-transfer token in an intermediate hop breaks the pair invariant check and the whole route reverts.`,
              severityRationale: 'The failure is a revert (denial of service for routes through taxed tokens), not a loss of funds; severity low.',
              confidenceEvidence: evidence,
              remediation: 'Use the ...SupportingFeeOnTransferTokens variant with a balance-before / balance-after check, or reject fee-on-transfer tokens on the path explicitly.',
              details: { method: c.method, path, route, sourceLine: s.line },
            }));
            entry.status = 'flagged';
          }
        }
      });

      // (c): hop loops that chain a computed output into the next transfer or swap.
      if (measured || excluded) continue;
      const loopRe = /\b(?:for|while)\s*\(/g;
      let lm: RegExpExecArray | null;
      while ((lm = loopRe.exec(fn.body)) !== null) {
        const parenOpen = fn.body.indexOf('(', lm.index);
        const parenClose = findMatching(fn.body, parenOpen, '(', ')');
        if (parenClose === -1) continue;
        const braceOpen = fn.body.indexOf('{', parenClose);
        if (braceOpen === -1 || fn.body.slice(parenClose + 1, braceOpen).trim() !== '') continue;
        const braceClose = findMatching(fn.body, braceOpen);
        if (braceClose === -1) continue;
        const loopBody = fn.body.slice(braceOpen + 1, braceClose);
        if (/\bbalanceOf\s*\(/.test(loopBody)) continue;
        const parts = loopBody.split(';');
        let offset = braceOpen + 1;
        const outputs = new Set<string>();
        for (const part of parts) {
          const t = part.trim();
          const asg = /^(?:[A-Za-z_$][\w$]*\s+)?([A-Za-z_$][\w$]*)\s*=(?!=)\s*([\s\S]+)$/.exec(t.replace(/^[{}\s]+/, ''));
          if (asg && HOP_OUTPUT.test(asg[2])) outputs.add(asg[1]);
          if (outputs.size > 0 && HOP_SINK.test(t) && mentionsAny(t.slice(t.search(HOP_SINK)), outputs)) {
            const at = fn.bodyOffset + offset + (part.length - part.trimStart().length);
            findings.push(makeFinding(source, at, {
              ruleId: RULE_ID, kind: 'chained-hop-amount', severity: 'medium', confidence: 'medium', ...ctx,
              message: `${fn.name} feeds the computed output of one hop (${[...outputs].join(', ')}) into the next hop without reading a balance; a fee-on-transfer token on the path makes every later hop overstate what it holds.`,
              severityRationale: 'Each taxed hop either reverts the route or makes the contract spend tokens it does not hold from pooled balances; severity medium.',
              confidenceEvidence: [`loop at line ${lineColumn(source, fn.bodyOffset + lm.index).line}`, `computed hop output: ${[...outputs].join(', ')}`, `sink: ${oneLine(t)}`, 'no balanceOf read inside the loop'],
              remediation: 'Read the pair\'s (or the contract\'s) balance of the hop token after each transfer and use the measured amount as the next hop\'s input.',
              details: { outputs: [...outputs] },
            }));
            break;
          }
          offset += part.length + 1;
        }
      }
    }
  }

  return {
    ruleId: RULE_ID,
    analyzed: true,
    findings: findings.sort((a, b) => a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind)),
    diagnostics,
    routerCalls: calls,
    limitations: [...limitations].sort(),
  };
}
