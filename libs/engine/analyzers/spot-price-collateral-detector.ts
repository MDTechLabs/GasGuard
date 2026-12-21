import {
  extractFunctions,
  findMatchingClose,
  lineAndColumn,
  prepareSoliditySource,
} from "./solidity-source-utils";

type SolidityFunction = ReturnType<typeof extractFunctions>[number];

export type SpotPriceSourceKind =
  | "amm-reserve-spot-price"
  | "uniswap-v3-slot0-spot-price"
  | "pool-balance-spot-price"
  | "dex-quote-spot-price";

export type CollateralOperationKind =
  | "borrow"
  | "liquidation"
  | "collateral-withdraw"
  | "collateral-valuation"
  | "vault-share-pricing";

export interface SpotPriceCollateralFinding {
  kind: SpotPriceSourceKind;
  operation: CollateralOperationKind;
  functionName: string;
  line: number;
  startColumn: number;
  endColumn: number;
  callSite: string;
  triggeringPath: string[];
  affectedStateOrCall: string;
  confidence: number;
  evidence: string[];
}

export interface SpotPriceCollateralDetection {
  findings: SpotPriceCollateralFinding[];
  diagnostics: string[];
}

interface SpotSourceMatch {
  kind: SpotPriceSourceKind;
  index: number;
  endIndex: number;
  callSite: string;
  evidence: string;
}

const RESERVE_SPOT_RE = /\.\s*getReserves\s*\(\s*\)/g;
const SLOT0_SPOT_RE = /\.\s*slot0\s*\(\s*\)/g;
const DEX_QUOTE_RE =
  /\.\s*(getAmountsOut|getAmountOut|getAmountsIn|getAmountIn|get_dy|get_dy_underlying|quote)\s*\(/g;
const POOL_BALANCE_RE =
  /\.\s*balanceOf\s*\(\s*(?:address\s*\(\s*)?([A-Za-z_$][\w$]*(?:pool|pair|amm|dex|lp)[A-Za-z0-9_$]*)(?:\s*\))?\s*\)/gi;

const SAFE_ORACLE_RE =
  /\b(?:latestRoundData|getRoundData|observe|consult|getPriceNoOlderThan|twapPrice|getTwap|timeWeighted)\s*\(/i;
const DEVIATION_GUARD_RE =
  /\b(?:maxDeviation|priceDeviation|deviationBps|maxSlippage|referencePrice|twapPrice|chainlinkPrice|oraclePrice)\b/i;

const BORROW_OP_RE =
  /\b(?:borrow|mintDebt|draw|openPosition|increaseDebt|takeLoan|issueDebt|mint)\b/i;
const LIQUIDATION_OP_RE = /\b(?:liquidate|seize|forceClose|badDebt|auctionCollateral)\b/i;
const COLLATERAL_WITHDRAW_RE =
  /\b(?:withdrawCollateral|removeCollateral|redeemCollateral|unlockCollateral)\b/i;
const COLLATERAL_VALUATION_RE =
  /\b(?:collateralValue|healthFactor|maxBorrow|accountLiquidity|isSolvent|checkSolvent|checkHealth|checkCollateral|ltv|collateralRatio|debtValue|borrowingPower|liquidationThreshold)\b/i;
const VAULT_SHARE_PRICING_RE =
  /\b(?:convertToAssets|convertToShares|previewDeposit|previewRedeem|deposit|withdraw|redeem)\b/i;

const STATE_MUTATION_OR_CHECK_RE =
  /\b(?:require|revert|if\s*\(|debt|borrowed|collateral|shares|balances|positions|seize|transfer|safeTransfer|_mint|_burn)\b/i;

function findDirectSpotSources(body: string): SpotSourceMatch[] {
  const matches: SpotSourceMatch[] = [];

  for (const m of body.matchAll(RESERVE_SPOT_RE)) {
    matches.push({
      kind: "amm-reserve-spot-price",
      index: m.index!,
      endIndex: m.index! + m[0].length,
      callSite: m[0].trim(),
      evidence: "Reads instant AMM reserves via getReserves() for pricing",
    });
  }

  for (const m of body.matchAll(SLOT0_SPOT_RE)) {
    matches.push({
      kind: "uniswap-v3-slot0-spot-price",
      index: m.index!,
      endIndex: m.index! + m[0].length,
      callSite: m[0].trim(),
      evidence: "Reads manipulable Uniswap V3 spot tick/sqrtPriceX96 via slot0()",
    });
  }

  for (const m of body.matchAll(DEX_QUOTE_RE)) {
    matches.push({
      kind: "dex-quote-spot-price",
      index: m.index!,
      endIndex: m.index! + m[0].length,
      callSite: `${m[1]}(...)`,
      evidence: `Reads instant DEX spot quote via ${m[1]}()`,
    });
  }

  const balanceMatches = [...body.matchAll(POOL_BALANCE_RE)];
  if (balanceMatches.length >= 2 || (balanceMatches.length === 1 && /\/|\*/.test(body))) {
    const first = balanceMatches[0];
    matches.push({
      kind: "pool-balance-spot-price",
      index: first.index!,
      endIndex: first.index! + first[0].length,
      callSite: first[0].trim(),
      evidence: `Derives spot price from raw pool token balance (${first[1]})`,
    });
  }

  return matches.sort((a, b) => a.index - b.index);
}

function classifyCollateralOperation(
  fnName: string,
  body: string,
): CollateralOperationKind | null {
  if (LIQUIDATION_OP_RE.test(fnName) || /\b(?:liquidate|seize)\b/i.test(body)) {
    return "liquidation";
  }
  if (COLLATERAL_WITHDRAW_RE.test(fnName)) {
    return "collateral-withdraw";
  }
  if (BORROW_OP_RE.test(fnName)) {
    return "borrow";
  }
  if (COLLATERAL_VALUATION_RE.test(fnName) || COLLATERAL_VALUATION_RE.test(body)) {
    return "collateral-valuation";
  }
  if (
    VAULT_SHARE_PRICING_RE.test(fnName) &&
    /\b(?:collateral|totalAssets|totalSupply|shares|debt)\b/i.test(body)
  ) {
    return "vault-share-pricing";
  }
  return null;
}

function hasDeviationSanityGuard(body: string): boolean {
  return SAFE_ORACLE_RE.test(body) && DEVIATION_GUARD_RE.test(body);
}

function isPureSwapSlippageContext(fnName: string, body: string): boolean {
  return (
    /\bswap\b/i.test(fnName) &&
    !COLLATERAL_VALUATION_RE.test(body) &&
    !LIQUIDATION_OP_RE.test(body) &&
    !BORROW_OP_RE.test(body)
  );
}

function extractAffectedStateOrCall(body: string, operation: CollateralOperationKind): string {
  const requireMatch = body.match(/\brequire\s*\(([^;]{1,120})\)/);
  if (requireMatch) {
    return `require(${requireMatch[1].trim()})`;
  }
  const writeMatch = body.match(
    /\b([A-Za-z_$][\w$]*(?:\s*\[[^\]]+\])?)\s*(?:\+=|-=|=)\s*[^;]{1,80};/,
  );
  if (writeMatch) {
    return writeMatch[0].trim();
  }
  return `${operation} valuation path`;
}

function isHelperFunction(fn: SolidityFunction): boolean {
  return (
    /\b(?:internal|private)\b/.test(fn.header) ||
    /\b(?:view|pure)\b/.test(fn.header)
  );
}

export function detectSpotPriceCollateralDependence(
  input: unknown,
): SpotPriceCollateralDetection {
  const prepared = prepareSoliditySource(input, "Spot-price collateral dependence");
  if (!prepared.ok) {
    return { findings: [], diagnostics: [prepared.diagnostic] };
  }

  const { code } = prepared;
  const functions = extractFunctions(code).filter(
    (fn) => fn.bodyStart >= 0 && fn.bodyEnd >= 0,
  );

  // Map helper functions that read a manipulable spot price without a deviation guard.
  const spotHelpers = new Map<string, SpotSourceMatch>();
  for (const fn of functions) {
    if (!fn.name || !isHelperFunction(fn)) continue;
    const body = code.slice(fn.bodyStart, fn.bodyEnd);
    if (hasDeviationSanityGuard(body)) continue;
    const direct = findDirectSpotSources(body);
    if (direct.length > 0) {
      spotHelpers.set(fn.name, direct[0]);
    }
  }

  // One-hop transitive propagation (e.g., _collateralValue -> _spotPrice -> getReserves).
  for (const fn of functions) {
    if (!fn.name || spotHelpers.has(fn.name) || !isHelperFunction(fn)) continue;
    const body = code.slice(fn.bodyStart, fn.bodyEnd);
    if (hasDeviationSanityGuard(body)) continue;
    for (const [helperName, sourceMatch] of spotHelpers.entries()) {
      const callRe = new RegExp(`\\b${helperName}\\s*\\(`);
      if (callRe.test(body)) {
        spotHelpers.set(fn.name, {
          ...sourceMatch,
          callSite: `${helperName}(...) -> ${sourceMatch.callSite}`,
          evidence: `Calls spot-price helper ${helperName}() (${sourceMatch.evidence})`,
        });
        break;
      }
    }
  }

  const findings: SpotPriceCollateralFinding[] = [];

  for (const fn of functions) {
    const body = code.slice(fn.bodyStart, fn.bodyEnd);
    if (isPureSwapSlippageContext(fn.name, body)) continue;
    if (hasDeviationSanityGuard(body)) continue;

    const operation = classifyCollateralOperation(fn.name, body);
    if (!operation) continue;

    // Skip pure/view helper functions that only compute a quote and are not
    // themselves collateral valuation entrypoints (e.g. external health/solvency checks).
    const isExternalOrPublic = /\b(?:external|public)\b/.test(fn.header);
    const isCollateralCheck =
      operation === "collateral-valuation" &&
      (isExternalOrPublic || STATE_MUTATION_OR_CHECK_RE.test(body));
    if (!isExternalOrPublic && !isCollateralCheck) continue;

    // Check direct spot-price reads first.
    const directSources = findDirectSpotSources(body);
    if (directSources.length > 0) {
      const src = directSources[0];
      const absStart = fn.bodyStart + src.index;
      const absEnd = fn.bodyStart + src.endIndex;
      const start = lineAndColumn(code, absStart);
      const end = lineAndColumn(code, absEnd);

      findings.push({
        kind: src.kind,
        operation,
        functionName: fn.name || "<anonymous>",
        line: start.line,
        startColumn: start.column,
        endColumn: end.column,
        callSite: src.callSite,
        triggeringPath: [fn.name || "<anonymous>", src.callSite],
        affectedStateOrCall: extractAffectedStateOrCall(body, operation),
        confidence: 0.9,
        evidence: [
          src.evidence,
          `Used in collateral-sensitive ${operation} function '${fn.name}' without TWAP or oracle deviation guard`,
        ],
      });
      continue;
    }

    // Check calls to internal/inherited spot-price helpers.
    for (const [helperName, helperSource] of spotHelpers.entries()) {
      if (helperName === fn.name) continue;
      const callRe = new RegExp(`\\b${helperName}\\s*\\(`);
      const match = callRe.exec(body);
      if (!match) continue;

      const open = fn.bodyStart + match.index + match[0].length - 1;
      const close = findMatchingClose(code, open);
      const absStart = fn.bodyStart + match.index;
      const absEnd = close > absStart ? close + 1 : absStart + match[0].length;
      const start = lineAndColumn(code, absStart);
      const end = lineAndColumn(code, absEnd);

      findings.push({
        kind: helperSource.kind,
        operation,
        functionName: fn.name || "<anonymous>",
        line: start.line,
        startColumn: start.column,
        endColumn: end.column,
        callSite: `${helperName}(...)`,
        triggeringPath: [fn.name || "<anonymous>", helperName, helperSource.callSite],
        affectedStateOrCall: extractAffectedStateOrCall(body, operation),
        confidence: 0.85,
        evidence: [
          helperSource.evidence,
          `Transitively invoked by collateral-sensitive ${operation} function '${fn.name}' without TWAP or oracle deviation guard`,
        ],
      });
      break;
    }
  }

  return { findings, diagnostics: [] };
}
