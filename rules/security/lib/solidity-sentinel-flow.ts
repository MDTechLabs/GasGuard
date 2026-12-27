/**
 * solidity-sentinel-flow — branch- and storage-sensitive semantic model that tracks
 * sentinel values (`0`, `address(0)`, `bytes32(0)`, `type(uint256).max`,
 * `type(int256).min`, `delete`, and sentinel constants) through storage variables,
 * control-flow branches, modifiers, inherited contracts, and library boundaries.
 *
 * Built on GasGuard's normalized multi-file `ProjectModel` and `solidity-lite`
 * structural helpers (never reading project config or executing external scripts).
 * Every entry point is pure, bounded, and total: malformed input and resource-limit
 * exhaustion produce structured diagnostics and explicit limitations instead of
 * throwing or silently succeeding.
 */
import {
  Diagnostic,
  findMatching,
  lineColumn,
  splitTopLevel,
} from './solidity-lite';
import {
  DEFAULT_LIMITS,
  ModelContract,
  ModelFunction,
  ModelState,
  ProjectLimits,
  ProjectModel,
  ProjectSource,
  buildProjectModel,
  functionsOf,
  stateVarsOf,
  unresolvedBases,
} from './project-model';

export type SentinelState =
  | 'uninitialized'
  | 'definite-sentinel'
  | 'maybe-sentinel'
  | 'non-sentinel'
  | 'unknown';

export type SentinelKind =
  | 'zero-address'
  | 'zero-number'
  | 'zero-bytes32'
  | 'max-uint'
  | 'min-int'
  | 'named-sentinel'
  | 'deleted-default';

export interface SentinelTraceStep {
  step:
    | 'declaration'
    | 'storage-write'
    | 'local-assign'
    | 'branch-refine'
    | 'branch-merge'
    | 'modifier-guard'
    | 'helper-call'
    | 'library-call'
    | 'dynamic-boundary'
    | 'sink';
  file: string;
  line: number;
  column: number;
  contract: string;
  function?: string;
  summary: string;
}

export interface TrackedValue {
  state: SentinelState;
  sentinelKind?: SentinelKind;
  origin: 'storage' | 'parameter' | 'local' | 'inherited-storage' | 'constant';
  /** True when the current value passed through an unresolved dynamic boundary. */
  taintedByDynamic: boolean;
  /** True when the value was explicitly established by a sentinel literal/delete or merge. */
  explicitSentinel: boolean;
  trace: SentinelTraceStep[];
}

export type SentinelSinkKind =
  | 'address-call'
  | 'token-transfer'
  | 'division-modulo'
  | 'sentinel-arithmetic'
  | 'storage-write';

export interface SentinelSinkObservation {
  contract: string;
  function: string;
  file: string;
  offset: number;
  line: number;
  column: number;
  variable: string;
  sinkKind: SentinelSinkKind;
  expression: string;
  value: TrackedValue;
  /** True when the value arrived from a branch merge where at least one branch carried a sentinel. */
  fromBranchMerge: boolean;
  /** Unresolved dynamic boundaries encountered along this function/contract path. */
  unresolvedBoundaries: string[];
}

export interface SentinelAnalysisLimits extends ProjectLimits {
  maxBranchDepth: number;
  maxCallDepth: number;
  maxStatementsPerFunction: number;
}

export const DEFAULT_SENTINEL_LIMITS: SentinelAnalysisLimits = {
  ...DEFAULT_LIMITS,
  maxBranchDepth: 16,
  maxCallDepth: 4,
  maxStatementsPerFunction: 400,
};

export interface SentinelFlowReport {
  analyzed: boolean;
  diagnostics: Diagnostic[];
  limitations: string[];
  observations: SentinelSinkObservation[];
  /** Cross-function storage sentinel summaries keyed by `Contract.varName`. */
  storageSummaries: Record<string, TrackedValue>;
  budgetExhausted: boolean;
}

type Env = Map<string, TrackedValue>;

const ZERO_ADDR_RE = /^(?:address\s*\(\s*0x0*\s*\)|address\s*\(\s*0\s*\)|0x0{40})$/;
const ZERO_NUM_RE = /^(?:0|0x0+|uint\d*\s*\(\s*0\s*\)|int\d*\s*\(\s*0\s*\))$/;
const ZERO_BYTES32_RE = /^(?:bytes32\s*\(\s*0x?0*\s*\)|0x0{64})$/;
const MAX_UINT_RE =
  /^(?:type\s*\(\s*uint(?:8|16|32|64|96|128|160|256)?\s*\)\s*\.\s*max|0x[fF]{8,64}|~uint(?:256)?\s*\(\s*0\s*\))$/;
const MIN_INT_RE = /^type\s*\(\s*int(?:8|16|32|64|128|256)?\s*\)\s*\.\s*min$/;
const NAMED_SENTINEL_RE =
  /^(?:[A-Z0-9_]*SENTINEL[A-Z0-9_]*|ZERO_ADDRESS|ADDRESS_ZERO|NULL_ADDRESS|EMPTY_ADDRESS|UNSET(?:_[A-Z0-9_]+)?|NONE(?:_[A-Z0-9_]+)?|INVALID_(?:ID|INDEX|VALUE|ADDRESS)|NO_(?:EXPIRY|DEADLINE|OWNER)|MAX_UINT\d*|UINT\d*_MAX)$/;
const DYNAMIC_CALL_RE = /\.(?:delegatecall|staticcall|call)\s*(?:\{[^}]*\})?\s*\(/;
const NON_ZERO_BUILTIN_RE =
  /^(?:msg\.sender|tx\.origin|address\s*\(\s*this\s*\)|block\.timestamp|block\.number|block\.chainid)$/;

const MAX_TRACE_LENGTH = 16;

function appendTrace(trace: SentinelTraceStep[], step: SentinelTraceStep): SentinelTraceStep[] {
  if (trace.length >= MAX_TRACE_LENGTH) return trace;
  const last = trace[trace.length - 1];
  if (last && last.step === step.step && last.line === step.line && last.summary === step.summary) {
    return trace;
  }
  return [...trace, step];
}

/** Classifies a Solidity literal or sentinel constant expression. */
export function classifySentinelLiteral(
  expr: string,
  sentinelConstants: ReadonlyMap<string, SentinelKind>,
): SentinelKind | null {
  const trimmed = stripOuterParens(expr.trim());
  if (!trimmed) return null;
  if (ZERO_ADDR_RE.test(trimmed)) return 'zero-address';
  if (ZERO_BYTES32_RE.test(trimmed)) return 'zero-bytes32';
  if (ZERO_NUM_RE.test(trimmed)) return 'zero-number';
  if (MAX_UINT_RE.test(trimmed)) return 'max-uint';
  if (MIN_INT_RE.test(trimmed)) return 'min-int';
  if (sentinelConstants.has(trimmed)) return sentinelConstants.get(trimmed)!;
  if (NAMED_SENTINEL_RE.test(trimmed)) return 'named-sentinel';
  return null;
}

function stripOuterParens(expr: string): string {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    const close = findMatching(s, 0, '(', ')');
    if (close === s.length - 1) {
      s = s.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return s;
}

function defaultSentinelKindForType(type: string): SentinelKind {
  const t = type.trim();
  if (/\baddress\b/.test(t)) return 'zero-address';
  if (/\bbytes32\b/.test(t)) return 'zero-bytes32';
  return 'zero-number';
}

/** Lattice join for two sentinel abstract states across control-flow merges. */
export function joinSentinelStates(a: SentinelState, b: SentinelState): SentinelState {
  if (a === b) return a;
  if (a === 'unknown' || b === 'unknown') {
    if (a === 'definite-sentinel' || b === 'definite-sentinel' || a === 'maybe-sentinel' || b === 'maybe-sentinel') {
      return 'maybe-sentinel';
    }
    return 'unknown';
  }
  if (a === 'maybe-sentinel' || b === 'maybe-sentinel') return 'maybe-sentinel';
  if (
    (a === 'definite-sentinel' || a === 'uninitialized') &&
    (b === 'definite-sentinel' || b === 'uninitialized')
  ) {
    return a === 'definite-sentinel' || b === 'definite-sentinel'
      ? 'definite-sentinel'
      : 'uninitialized';
  }
  // One side is sentinel/uninitialized and the other is non-sentinel -> branch merge leak.
  return 'maybe-sentinel';
}

function joinValues(
  a: TrackedValue | undefined,
  b: TrackedValue | undefined,
  mergeStep: SentinelTraceStep,
): TrackedValue | undefined {
  if (!a) return b;
  if (!b) return a;
  const state = joinSentinelStates(a.state, b.state);
  const sentinelKind = a.sentinelKind ?? b.sentinelKind;
  const taintedByDynamic = a.taintedByDynamic || b.taintedByDynamic;
  const explicitSentinel = a.explicitSentinel || b.explicitSentinel;
  const changedByMerge = a.state !== b.state;
  const baseTrace =
    a.state === 'definite-sentinel' || a.state === 'maybe-sentinel' ? a.trace : b.trace;
  return {
    state,
    sentinelKind,
    origin: a.origin,
    taintedByDynamic,
    explicitSentinel,
    trace: changedByMerge ? appendTrace(baseTrace, mergeStep) : baseTrace,
  };
}

function cloneEnv(env: Env): Env {
  const next: Env = new Map();
  for (const [k, v] of env) {
    next.set(k, { ...v, trace: [...v.trace] });
  }
  return next;
}

function joinEnvs(a: Env, b: Env, mergeStep: SentinelTraceStep): Env {
  const out: Env = new Map();
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const key of keys) {
    const joined = joinValues(a.get(key), b.get(key), mergeStep);
    if (joined) out.set(key, joined);
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Structured statement parser (preserves if/else, loops, assembly, and source offsets)
// ---------------------------------------------------------------------------------------

type StmtNode =
  | { kind: 'simple'; text: string; offset: number }
  | { kind: 'block'; body: StmtNode[]; offset: number }
  | {
      kind: 'if';
      cond: string;
      thenBranch: StmtNode[];
      elseBranch: StmtNode[] | null;
      offset: number;
    }
  | { kind: 'loop'; cond: string; body: StmtNode[]; offset: number }
  | { kind: 'assembly'; text: string; offset: number };

function skipWs(text: string, idx: number): number {
  while (idx < text.length && /\s/.test(text[idx])) idx++;
  return idx;
}

function parseBlockStatements(
  masked: string,
  start: number,
  end: number,
  counter: { count: number; limit: number; exhausted: boolean },
): StmtNode[] {
  const out: StmtNode[] = [];
  let i = skipWs(masked, start);
  while (i < end) {
    if (counter.count >= counter.limit) {
      counter.exhausted = true;
      break;
    }
    const parsed = parseSingleStatement(masked, i, end, counter);
    if (!parsed) break;
    if (parsed.node) out.push(parsed.node);
    i = skipWs(masked, parsed.next);
  }
  return out;
}

function parseSingleStatement(
  masked: string,
  start: number,
  end: number,
  counter: { count: number; limit: number; exhausted: boolean },
): { node: StmtNode | null; next: number } | null {
  const i = skipWs(masked, start);
  if (i >= end) return null;
  counter.count++;

  const ch = masked[i];
  if (ch === ';') return { node: null, next: i + 1 };

  // Nested block `{ ... }`
  if (ch === '{') {
    const close = findMatching(masked, i, '{', '}');
    if (close === -1 || close >= end) {
      return { node: { kind: 'simple', text: masked.slice(i, end).trim(), offset: i }, next: end };
    }
    const body = parseBlockStatements(masked, i + 1, close, counter);
    return { node: { kind: 'block', body, offset: i }, next: close + 1 };
  }

  // `unchecked { ... }`
  const uncheckedMatch = /^unchecked\b/.exec(masked.slice(i, end));
  if (uncheckedMatch) {
    const brace = skipWs(masked, i + uncheckedMatch[0].length);
    if (masked[brace] === '{') {
      const close = findMatching(masked, brace, '{', '}');
      if (close !== -1 && close < end) {
        const body = parseBlockStatements(masked, brace + 1, close, counter);
        return { node: { kind: 'block', body, offset: i }, next: close + 1 };
      }
    }
  }

  // `assembly ... { ... }`
  const asmMatch = /^assembly\b(?:\s*"[^"]*")?(?:\s*\([^)]*\))?/.exec(masked.slice(i, end));
  if (asmMatch) {
    const brace = skipWs(masked, i + asmMatch[0].length);
    if (masked[brace] === '{') {
      const close = findMatching(masked, brace, '{', '}');
      const stop = close === -1 || close >= end ? end : close + 1;
      return {
        node: { kind: 'assembly', text: masked.slice(i, stop), offset: i },
        next: stop,
      };
    }
  }

  // `if (cond) thenStmt [else elseStmt]`
  if (/^if\b/.test(masked.slice(i, end))) {
    const openParen = skipWs(masked, i + 2);
    if (masked[openParen] === '(') {
      const closeParen = findMatching(masked, openParen, '(', ')');
      if (closeParen !== -1 && closeParen < end) {
        const cond = masked.slice(openParen + 1, closeParen).trim();
        const thenParsed = parseSingleStatement(masked, closeParen + 1, end, counter);
        if (!thenParsed) return { node: null, next: end };
        const thenBranch = thenParsed.node
          ? thenParsed.node.kind === 'block'
            ? thenParsed.node.body
            : [thenParsed.node]
          : [];
        let next = skipWs(masked, thenParsed.next);
        let elseBranch: StmtNode[] | null = null;
        if (/^else\b/.test(masked.slice(next, end))) {
          const elseParsed = parseSingleStatement(masked, next + 4, end, counter);
          if (elseParsed) {
            elseBranch = elseParsed.node
              ? elseParsed.node.kind === 'block'
                ? elseParsed.node.body
                : [elseParsed.node]
              : [];
            next = elseParsed.next;
          }
        }
        return {
          node: { kind: 'if', cond, thenBranch, elseBranch, offset: i },
          next,
        };
      }
    }
  }

  // `for (...) body` or `while (...) body`
  const loopMatch = /^(?:for|while)\b/.exec(masked.slice(i, end));
  if (loopMatch) {
    const openParen = skipWs(masked, i + loopMatch[0].length);
    if (masked[openParen] === '(') {
      const closeParen = findMatching(masked, openParen, '(', ')');
      if (closeParen !== -1 && closeParen < end) {
        const cond = masked.slice(openParen + 1, closeParen).trim();
        const bodyParsed = parseSingleStatement(masked, closeParen + 1, end, counter);
        const body = bodyParsed?.node
          ? bodyParsed.node.kind === 'block'
            ? bodyParsed.node.body
            : [bodyParsed.node]
          : [];
        return {
          node: { kind: 'loop', cond, body, offset: i },
          next: bodyParsed ? bodyParsed.next : end,
        };
      }
    }
  }

  // Simple statement terminated by `;` (respecting parentheses and braces).
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let k = i;
  while (k < end) {
    const c = masked[k];
    if (c === '(') depthParen++;
    else if (c === ')') depthParen = Math.max(0, depthParen - 1);
    else if (c === '[') depthBracket++;
    else if (c === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (c === '{') depthBrace++;
    else if (c === '}') {
      if (depthBrace === 0) break;
      depthBrace--;
    } else if (c === ';' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const text = masked.slice(i, k).trim();
      return { node: text ? { kind: 'simple', text, offset: i } : null, next: k + 1 };
    }
    k++;
  }
  const tail = masked.slice(i, k).trim();
  return { node: tail ? { kind: 'simple', text: tail, offset: i } : null, next: Math.max(k, i + 1) };
}

// ---------------------------------------------------------------------------------------
// Guard / condition extraction & path refinement
// ---------------------------------------------------------------------------------------

interface GuardClause {
  variable: string;
  op: '==' | '!=' | '>' | '<' | '>=' | '<=';
  sentinelKind: SentinelKind;
}

function extractGuardClauses(
  cond: string,
  sentinelConstants: ReadonlyMap<string, SentinelKind>,
): GuardClause[] {
  const clauses: GuardClause[] = [];
  const cleaned = stripOuterParens(cond);
  // Split on `&&` at top level only (conjunctive guards all hold on the true branch).
  const parts = splitLogicalAnd(cleaned);
  for (const part of parts) {
    const expr = stripOuterParens(part);
    const cmp =
      /^([A-Za-z_$][\w$]*(?:\s*\[[^\]]*\])?)\s*(==|!=|>=|<=|>|<)\s*(.+)$/.exec(expr) ??
      /^(.+?)\s*(==|!=|>=|<=|>|<)\s*([A-Za-z_$][\w$]*(?:\s*\[[^\]]*\])?)$/.exec(expr);
    if (!cmp) continue;

    // Determine which side is variable vs sentinel literal.
    let rawVar = cmp[1].trim();
    let op = cmp[2] as GuardClause['op'];
    let rawLit = cmp[3].trim();
    let sentinel = classifySentinelLiteral(rawLit, sentinelConstants);
    if (!sentinel) {
      const swappedSentinel = classifySentinelLiteral(rawVar, sentinelConstants);
      if (!swappedSentinel) continue;
      sentinel = swappedSentinel;
      rawVar = rawLit;
      op = flipOp(op);
    }
    const baseVar = baseIdentifier(rawVar);
    if (!baseVar) continue;
    clauses.push({ variable: baseVar, op, sentinelKind: sentinel });
  }
  return clauses;
}

function splitLogicalAnd(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && expr[i] === '&' && expr[i + 1] === '&') {
      parts.push(expr.slice(start, i).trim());
      start = i + 2;
      i++;
    } else if (depth === 0 && expr[i] === '|' && expr[i + 1] === '|') {
      // Disjunction cannot refine individual conjunctive clauses safely.
      return [];
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function flipOp(op: GuardClause['op']): GuardClause['op'] {
  switch (op) {
    case '>':
      return '<';
    case '<':
      return '>';
    case '>=':
      return '<=';
    case '<=':
      return '>=';
    default:
      return op;
  }
}

function baseIdentifier(expr: string): string | null {
  const m = /^([A-Za-z_$][\w$]*)/.exec(expr.trim());
  if (!m) return null;
  const id = m[1];
  if (['require', 'assert', 'revert', 'return', 'address', 'uint', 'uint256', 'int256', 'bytes32', 'type'].includes(id)) {
    return null;
  }
  return id;
}

function applyGuardRefinement(
  env: Env,
  clauses: GuardClause[],
  polarity: 'true' | 'false',
  stepFactory: (summary: string) => SentinelTraceStep,
): void {
  for (const c of clauses) {
    const cur = env.get(c.variable);
    const effectiveOp = polarity === 'true' ? c.op : negateOp(c.op);
    const nextState = refinedStateForOp(effectiveOp, c.sentinelKind);
    if (!nextState) continue;
    const base: TrackedValue = cur ?? {
      state: 'unknown',
      origin: 'local',
      taintedByDynamic: false,
      explicitSentinel: false,
      trace: [],
    };
    env.set(c.variable, {
      ...base,
      state: nextState,
      sentinelKind: nextState === 'non-sentinel' ? undefined : c.sentinelKind,
      explicitSentinel: nextState === 'definite-sentinel' ? true : base.explicitSentinel,
      trace: appendTrace(
        base.trace,
        stepFactory(`Refined \`${c.variable}\` to ${nextState} via \`${c.variable} ${effectiveOp} ${c.sentinelKind}\``),
      ),
    });
  }
}

function negateOp(op: GuardClause['op']): GuardClause['op'] {
  switch (op) {
    case '==':
      return '!=';
    case '!=':
      return '==';
    case '>':
      return '<=';
    case '<=':
      return '>';
    case '<':
      return '>=';
    case '>=':
      return '<';
  }
}

function refinedStateForOp(op: GuardClause['op'], kind: SentinelKind): SentinelState | null {
  if (op === '!=') return 'non-sentinel';
  if (op === '==') return 'definite-sentinel';
  if (op === '>' && (kind === 'zero-number' || kind === 'min-int')) return 'non-sentinel';
  if (op === '<' && kind === 'max-uint') return 'non-sentinel';
  return null;
}

function branchAlwaysExits(nodes: StmtNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === 'simple') {
      const t = node.text.trim();
      if (/^(?:revert\b|return\b|selfdestruct\b)/.test(t)) return true;
      if (/^(?:require|assert)\s*\(\s*false\b/.test(t)) return true;
    } else if (node.kind === 'block') {
      if (branchAlwaysExits(node.body)) return true;
    } else if (node.kind === 'if' && node.elseBranch) {
      if (branchAlwaysExits(node.thenBranch) && branchAlwaysExits(node.elseBranch)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------
// Main analyzer
// ---------------------------------------------------------------------------------------

interface AnalysisContext {
  model: ProjectModel;
  limits: SentinelAnalysisLimits;
  diagnostics: Diagnostic[];
  limitations: string[];
  observations: SentinelSinkObservation[];
  budgetExhausted: boolean;
  sentinelConstants: Map<string, SentinelKind>;
  libraries: Map<string, ModelContract>;
}

function extractSentinelConstants(model: ProjectModel): Map<string, SentinelKind> {
  const out = new Map<string, SentinelKind>();
  for (const contract of model.contracts.values()) {
    const file = model.files.get(contract.file);
    if (!file) continue;
    const close = findMatching(file.masked, contract.open, '{', '}');
    if (close === -1) continue;
    const body = file.masked.slice(contract.open + 1, close);
    const constRe =
      /\b(?:constant|immutable)\s+(?:(?:public|private|internal)\s+)*([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/g;
    for (const m of body.matchAll(constRe)) {
      const name = m[1];
      const rhs = m[2].trim();
      const cls = classifySentinelLiteral(rhs, out);
      if (cls) out.set(name, cls);
    }
    const constReAlt =
      /\b(?:public|private|internal)\s+(?:constant|immutable)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/g;
    for (const m of body.matchAll(constReAlt)) {
      const name = m[1];
      const rhs = m[2].trim();
      const cls = classifySentinelLiteral(rhs, out);
      if (cls) out.set(name, cls);
    }
  }
  return out;
}

function collectModifiers(model: ProjectModel, contractName: string): Map<string, ModelFunction> {
  const mods = new Map<string, ModelFunction>();
  for (const fn of functionsOf(model, contractName)) {
    if (fn.kind === 'modifier' && fn.hasBody) {
      mods.set(fn.name, fn);
    }
  }
  return mods;
}

function extractAppliedModifiers(
  fn: ModelFunction,
  modifiers: Map<string, ModelFunction>,
): Array<{ mod: ModelFunction; args: string[] }> {
  const applied: Array<{ mod: ModelFunction; args: string[] }> = [];
  const header = fn.header;
  for (const [name, mod] of modifiers) {
    const re = new RegExp(`\\b${name}\\b(?:\\s*\\(([^)]*)\\))?`);
    const m = re.exec(header);
    if (!m && !fn.modifiers.includes(name)) continue;
    const args = m?.[1] ? splitTopLevel(m[1]).map((a) => a.trim()).filter(Boolean) : [];
    applied.push({ mod, args });
  }
  return applied;
}

function isVirtualOverridden(model: ProjectModel, contractName: string, fn: ModelFunction): boolean {
  if (!/\bvirtual\b/.test(fn.header)) return false;
  for (const other of model.contracts.values()) {
    if (other.name === contractName) continue;
    if (!other.bases.includes(contractName)) continue;
    const overridden = other.functions.some((f) => f.kind === 'function' && f.name === fn.name);
    if (overridden) return true;
  }
  return false;
}

function evaluateExpression(
  expr: string,
  env: Env,
  ctx: AnalysisContext,
  step: SentinelTraceStep,
): TrackedValue {
  const cleaned = stripOuterParens(expr.trim());
  const litKind = classifySentinelLiteral(cleaned, ctx.sentinelConstants);
  if (litKind) {
    return {
      state: 'definite-sentinel',
      sentinelKind: litKind,
      origin: 'local',
      taintedByDynamic: false,
      explicitSentinel: true,
      trace: [step],
    };
  }

  // Ternary expression `cond ? a : b` -> evaluate both arms with branch refinement and join!
  const ternary = splitTopLevelTernary(cleaned);
  if (ternary) {
    const clauses = extractGuardClauses(ternary.cond, ctx.sentinelConstants);
    const thenEnv = cloneEnv(env);
    const elseEnv = cloneEnv(env);
    applyGuardRefinement(thenEnv, clauses, 'true', (summary) => ({
      ...step,
      step: 'branch-refine',
      summary,
    }));
    applyGuardRefinement(elseEnv, clauses, 'false', (summary) => ({
      ...step,
      step: 'branch-refine',
      summary,
    }));
    const vThen = evaluateExpression(ternary.whenTrue, thenEnv, ctx, step);
    const vElse = evaluateExpression(ternary.whenFalse, elseEnv, ctx, step);
    return (
      joinValues(vThen, vElse, {
        ...step,
        step: 'branch-merge',
        summary: `Ternary merge of \`${ternary.whenTrue}\` (${vThen.state}) and \`${ternary.whenFalse}\` (${vElse.state})`,
      }) ?? vThen
    );
  }

  if (NON_ZERO_BUILTIN_RE.test(cleaned)) {
    return {
      state: 'non-sentinel',
      origin: 'local',
      taintedByDynamic: false,
      explicitSentinel: false,
      trace: [step],
    };
  }

  // Non-zero numeric literal (e.g. `1`, `100`, `1e18`, `0x1234`)
  if (/^(?:[1-9][\d_]*(?:e\d+)?|0x[0-9a-fA-F]*[1-9a-fA-F][0-9a-fA-F]*)$/.test(cleaned) && !MAX_UINT_RE.test(cleaned)) {
    return {
      state: 'non-sentinel',
      origin: 'local',
      taintedByDynamic: false,
      explicitSentinel: false,
      trace: [step],
    };
  }

  // Direct variable / mapping read `foo` or `foo[k]`
  const directId = /^([A-Za-z_$][\w$]*)(?:\s*\[[^\]]*\])?$/.exec(cleaned);
  if (directId) {
    const existing = env.get(directId[1]);
    if (existing) {
      return {
        ...existing,
        trace: appendTrace(existing.trace, step),
      };
    }
  }

  // External / low-level call or unresolved function call -> unknown dynamic boundary
  if (DYNAMIC_CALL_RE.test(cleaned) || /\b[A-Za-z_$][\w$]*\s*\.\s*[A-Za-z_$][\w$]*\s*\(/.test(cleaned)) {
    return {
      state: 'unknown',
      origin: 'local',
      taintedByDynamic: true,
      explicitSentinel: false,
      trace: [
        {
          ...step,
          step: 'dynamic-boundary',
          summary: `Unresolved external/dynamic call result in \`${cleaned.slice(0, 60)}\``,
        },
      ],
    };
  }

  // Default conservative unknown for arbitrary complex expressions
  return {
    state: 'unknown',
    origin: 'local',
    taintedByDynamic: false,
    explicitSentinel: false,
    trace: [step],
  };
}

function splitTopLevelTernary(expr: string): { cond: string; whenTrue: string; whenFalse: string } | null {
  let depth = 0;
  let qIdx = -1;
  let cIdx = -1;
  let ternaryDepth = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (c === '?') {
        if (qIdx === -1) qIdx = i;
        ternaryDepth++;
      } else if (c === ':') {
        ternaryDepth--;
        if (ternaryDepth === 0 && qIdx !== -1) {
          cIdx = i;
          break;
        }
      }
    }
  }
  if (qIdx === -1 || cIdx === -1) return null;
  return {
    cond: expr.slice(0, qIdx).trim(),
    whenTrue: expr.slice(qIdx + 1, cIdx).trim(),
    whenFalse: expr.slice(cIdx + 1).trim(),
  };
}

function findSinksInStatement(
  stmtText: string,
  env: Env,
  contract: ModelContract,
  fn: ModelFunction,
  offset: number,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  fromBranchMergeVars: Set<string>,
): void {
  const fileObj = ctx.model.files.get(fn.file);
  if (!fileObj) return;
  const loc = lineColumn(fileObj.source, offset);
  const recordSink = (variable: string, sinkKind: SentinelSinkKind) => {
    const val = env.get(variable);
    if (!val) return;
    if (val.state !== 'definite-sentinel' && val.state !== 'maybe-sentinel' && val.state !== 'uninitialized') {
      return;
    }
    const trace = appendTrace(val.trace, {
      step: 'sink',
      file: fn.file,
      line: loc.line,
      column: loc.column,
      contract: contract.name,
      function: fn.name,
      summary: `Consumed \`${variable}\` (${val.state}) at ${sinkKind} sink`,
    });
    ctx.observations.push({
      contract: contract.name,
      function: fn.name,
      file: fn.file,
      offset,
      line: loc.line,
      column: loc.column,
      variable,
      sinkKind,
      expression: stmtText.slice(0, 140),
      value: { ...val, trace },
      fromBranchMerge: fromBranchMergeVars.has(variable) || val.trace.some((s) => s.step === 'branch-merge'),
      unresolvedBoundaries: [...unresolvedBoundaries],
    });
  };

  // 1. Address call / transfer / delegatecall target: `target.call{...}(...)`, `payable(target).transfer(...)`, `IToken(target).foo(...)`
  for (const m of stmtText.matchAll(
    /\b(?:payable\s*\(\s*)?([A-Za-z_$][\w$]*)\s*\)?\s*\.\s*(?:call|delegatecall|staticcall|transfer|send)\b/g,
  )) {
    const target = m[1];
    const val = env.get(target);
    if (val && (val.sentinelKind === 'zero-address' || val.sentinelKind === 'deleted-default' || val.sentinelKind === 'named-sentinel')) {
      recordSink(target, 'address-call');
    }
  }

  // 2. ERC20 / ERC721 transfer recipient: `.transfer(to, amt)` / `.safeTransfer(to, amt)` / `.transferFrom(from, to, amt)`
  for (const m of stmtText.matchAll(
    /\.\s*(?:safeTransfer|transfer|safeTransferFrom|transferFrom|mint)\s*\(([^)]*)\)/g,
  )) {
    const fnCall = m[0];
    const args = splitTopLevel(m[1]).map((a) => a.trim());
    const recipientExpr = /\b(?:safeTransferFrom|transferFrom)\b/.test(fnCall) ? args[1] : args[0];
    const recipientVar = recipientExpr ? baseIdentifier(recipientExpr) : null;
    if (recipientVar) {
      const val = env.get(recipientVar);
      if (val && (val.sentinelKind === 'zero-address' || val.sentinelKind === 'deleted-default' || val.sentinelKind === 'named-sentinel')) {
        recordSink(recipientVar, 'token-transfer');
      }
    }
    const amountExpr = /\b(?:safeTransferFrom|transferFrom)\b/.test(fnCall) ? args[2] : args[1];
    const amountVar = amountExpr ? baseIdentifier(amountExpr) : null;
    if (amountVar) {
      const val = env.get(amountVar);
      if (val && (val.sentinelKind === 'max-uint' || val.sentinelKind === 'min-int' || val.sentinelKind === 'named-sentinel')) {
        recordSink(amountVar, 'sentinel-arithmetic');
      }
    }
  }

  // 3. Division / modulo by zero sentinel: `expr / divisor` or `expr % divisor`
  for (const m of stmtText.matchAll(/(?:^|[^/])([/%])\s*\(?\s*([A-Za-z_$][\w$]*)/g)) {
    const divisor = m[2];
    const val = env.get(divisor);
    if (val && (val.sentinelKind === 'zero-number' || val.sentinelKind === 'deleted-default' || val.sentinelKind === 'named-sentinel')) {
      recordSink(divisor, 'division-modulo');
    }
  }

  // 4. Arithmetic on max-uint / min-int / named sentinel: `sentinel + 1`, `sentinel * x`, `x - sentinel`, `x + sentinel`
  for (const m of stmtText.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:[+\-*]|\/)\s*([A-Za-z_$0-9][\w$]*)/g)) {
    for (const operand of [m[1], m[2]]) {
      const val = env.get(operand);
      if (val && (val.sentinelKind === 'max-uint' || val.sentinelKind === 'min-int')) {
        recordSink(operand, 'sentinel-arithmetic');
      }
    }
  }
}

function executeStatements(
  nodes: StmtNode[],
  env: Env,
  contract: ModelContract,
  fn: ModelFunction,
  stateVarMap: Map<string, ModelState>,
  fnMap: Map<string, ModelFunction>,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  depth: number,
  callDepth: number,
  fromBranchMergeVars: Set<string>,
): { env: Env; exited: boolean } {
  let cur = env;
  const fileObj = ctx.model.files.get(fn.file);
  if (!fileObj) return { env: cur, exited: false };

  for (const node of nodes) {
    const loc = lineColumn(fileObj.source, node.offset);
    const makeStep = (step: SentinelTraceStep['step'], summary: string): SentinelTraceStep => ({
      step,
      file: fn.file,
      line: loc.line,
      column: loc.column,
      contract: contract.name,
      function: fn.name,
      summary,
    });

    if (node.kind === 'assembly') {
      unresolvedBoundaries.push(`inline-assembly:${fn.name}@L${loc.line}`);
      // Any variable referenced inside assembly becomes conservatively unknown.
      for (const key of cur.keys()) {
        if (new RegExp(`\\b${key}\\b`).test(node.text)) {
          const prev = cur.get(key)!;
          cur.set(key, {
            ...prev,
            state: 'unknown',
            taintedByDynamic: true,
            trace: appendTrace(
              prev.trace,
              makeStep('dynamic-boundary', `Inline assembly interacts with \`${key}\`; value becomes unknown`),
            ),
          });
        }
      }
      continue;
    }

    if (node.kind === 'block') {
      const res = executeStatements(
        node.body,
        cur,
        contract,
        fn,
        stateVarMap,
        fnMap,
        unresolvedBoundaries,
        ctx,
        depth,
        callDepth,
        fromBranchMergeVars,
      );
      cur = res.env;
      if (res.exited) return { env: cur, exited: true };
      continue;
    }

    if (node.kind === 'if') {
      if (depth >= ctx.limits.maxBranchDepth) {
        ctx.budgetExhausted = true;
        ctx.diagnostics.push({
          level: 'warning',
          code: 'analysis-budget-exhausted',
          message: `Branch depth limit (${ctx.limits.maxBranchDepth}) reached in ${contract.name}.${fn.name}; further branch refinement skipped.`,
          line: loc.line,
        });
        unresolvedBoundaries.push(`branch-depth-cap:${fn.name}@L${loc.line}`);
        continue;
      }

      const clauses = extractGuardClauses(node.cond, ctx.sentinelConstants);
      const thenEnv = cloneEnv(cur);
      const elseEnv = cloneEnv(cur);

      applyGuardRefinement(thenEnv, clauses, 'true', (summary) => makeStep('branch-refine', summary));
      applyGuardRefinement(elseEnv, clauses, 'false', (summary) => makeStep('branch-refine', summary));

      const thenRes = executeStatements(
        node.thenBranch,
        thenEnv,
        contract,
        fn,
        stateVarMap,
        fnMap,
        unresolvedBoundaries,
        ctx,
        depth + 1,
        callDepth,
        new Set(fromBranchMergeVars),
      );
      const elseRes = node.elseBranch
        ? executeStatements(
            node.elseBranch,
            elseEnv,
            contract,
            fn,
            stateVarMap,
            fnMap,
            unresolvedBoundaries,
            ctx,
            depth + 1,
            callDepth,
            new Set(fromBranchMergeVars),
          )
        : { env: elseEnv, exited: false };

      if (thenRes.exited && elseRes.exited) {
        return { env: cur, exited: true };
      }
      if (thenRes.exited) {
        cur = elseRes.env;
        continue;
      }
      if (elseRes.exited) {
        cur = thenRes.env;
        continue;
      }

      // Track variables whose state diverged across branches and merged into `maybe-sentinel`.
      const merged = joinEnvs(
        thenRes.env,
        elseRes.env,
        makeStep('branch-merge', `Merged branch states after \`if (${node.cond.slice(0, 60)})\``),
      );
      for (const [k, v] of merged) {
        const tVal = thenRes.env.get(k);
        const eVal = elseRes.env.get(k);
        if (v.state === 'maybe-sentinel' && tVal?.state !== eVal?.state) {
          fromBranchMergeVars.add(k);
        }
      }
      cur = merged;
      continue;
    }

    if (node.kind === 'loop') {
      if (depth >= ctx.limits.maxBranchDepth) {
        ctx.budgetExhausted = true;
        unresolvedBoundaries.push(`loop-depth-cap:${fn.name}@L${loc.line}`);
        continue;
      }
      // Execute loop body once and join with pre-loop state (0 or >=1 iterations).
      const bodyRes = executeStatements(
        node.body,
        cloneEnv(cur),
        contract,
        fn,
        stateVarMap,
        fnMap,
        unresolvedBoundaries,
        ctx,
        depth + 1,
        callDepth,
        new Set(fromBranchMergeVars),
      );
      cur = joinEnvs(
        cur,
        bodyRes.env,
        makeStep('branch-merge', `Joined loop entry/body states in ${contract.name}.${fn.name}`),
      );
      continue;
    }

    // Simple statement
    const text = node.text.trim();
    if (!text) continue;

    // Early exit?
    if (/^(?:revert\b|return\b|selfdestruct\b)/.test(text)) {
      findSinksInStatement(text, cur, contract, fn, node.offset, unresolvedBoundaries, ctx, fromBranchMergeVars);
      return { env: cur, exited: true };
    }

    // `require(cond, ...)` or `assert(cond)`
    const reqMatch = /^(?:require|assert)\s*\(([\s\S]*)\)$/.exec(text);
    if (reqMatch) {
      const args = splitTopLevel(reqMatch[1]);
      if (args[0]) {
        const clauses = extractGuardClauses(args[0], ctx.sentinelConstants);
        applyGuardRefinement(cur, clauses, 'true', (summary) => makeStep('branch-refine', summary));
      }
      continue;
    }

    // `delete x` or `delete x[k]` -> writes definite sentinel default!
    const delMatch = /^delete\s+([A-Za-z_$][\w$]*)(?:\s*\[[^\]]*\])?$/.exec(text);
    if (delMatch) {
      const target = delMatch[1];
      const sv = stateVarMap.get(target);
      const kind = sv ? defaultSentinelKindForType(sv.type) : 'deleted-default';
      cur.set(target, {
        state: 'definite-sentinel',
        sentinelKind: kind,
        origin: sv ? (sv.contract !== contract.name ? 'inherited-storage' : 'storage') : 'local',
        taintedByDynamic: false,
        explicitSentinel: true,
        trace: [makeStep(sv ? 'storage-write' : 'local-assign', `\`delete ${target}\` sets ${kind} sentinel`)],
      });
      continue;
    }

    // Check sinks on RHS / call arguments BEFORE updating LHS.
    findSinksInStatement(text, cur, contract, fn, node.offset, unresolvedBoundaries, ctx, fromBranchMergeVars);

    // Local declaration + assignment: `type [memory|storage|calldata] name = rhs`
    const declAssign =
      /^(?:u?int\d*|address(?:\s+payable)?|bytes\d*|bool|string|[A-Za-z_$][\w$]*)\s+(?:(?:memory|storage|calldata)\s+)?([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/.exec(
        text,
      );
    if (declAssign) {
      const varName = declAssign[1];
      const rhs = declAssign[2].trim();
      const val = evaluateExpression(
        rhs,
        cur,
        ctx,
        makeStep('local-assign', `Assigned \`${varName} = ${rhs.slice(0, 60)}\``),
      );
      cur.set(varName, { ...val, origin: val.origin === 'storage' || val.origin === 'inherited-storage' ? val.origin : 'local' });
      continue;
    }

    // Local declaration without initializer: `uint256 x` / `address target` -> default zero sentinel!
    const bareDecl =
      /^(u?int\d*|address(?:\s+payable)?|bytes32)\s+([A-Za-z_$][\w$]*)$/.exec(text);
    if (bareDecl) {
      const typeName = bareDecl[1];
      const varName = bareDecl[2];
      const kind = defaultSentinelKindForType(typeName);
      cur.set(varName, {
        state: 'uninitialized',
        sentinelKind: kind,
        origin: 'local',
        taintedByDynamic: false,
        explicitSentinel: false,
        trace: [makeStep('declaration', `Uninitialized local \`${varName}\` defaults to ${kind}`)],
      });
      continue;
    }

    // Plain assignment: `target[k] = rhs` or `target = rhs`
    const assignMatch =
      /^([A-Za-z_$][\w$]*)(?:\s*\[[^\]]*\])?\s*=(?![=>])\s*([\s\S]+)$/.exec(text);
    if (assignMatch) {
      const lhs = assignMatch[1];
      const rhs = assignMatch[2].trim();
      const sv = stateVarMap.get(lhs);
      const val = evaluateExpression(
        rhs,
        cur,
        ctx,
        makeStep(sv ? 'storage-write' : 'local-assign', `Assigned \`${lhs} = ${rhs.slice(0, 60)}\``),
      );
      cur.set(lhs, {
        ...val,
        origin: sv ? (sv.contract !== contract.name ? 'inherited-storage' : 'storage') : val.origin,
      });
      continue;
    }

    // Internal helper call or library call: `helper(arg1, ...)` or `Lib.validate(arg1)` or `arg1.validate()`
    if (callDepth < ctx.limits.maxCallDepth) {
      inlineHelperOrLibraryCall(text, cur, contract, fn, stateVarMap, fnMap, unresolvedBoundaries, ctx, depth, callDepth, fromBranchMergeVars, makeStep);
    } else if (/\b[A-Za-z_$][\w$]*\s*\(/.test(text)) {
      ctx.budgetExhausted = true;
      unresolvedBoundaries.push(`call-depth-cap:${fn.name}@L${loc.line}`);
    }
  }

  return { env: cur, exited: false };
}

function inlineHelperOrLibraryCall(
  stmtText: string,
  env: Env,
  contract: ModelContract,
  caller: ModelFunction,
  stateVarMap: Map<string, ModelState>,
  fnMap: Map<string, ModelFunction>,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  depth: number,
  callDepth: number,
  fromBranchMergeVars: Set<string>,
  makeStep: (step: SentinelTraceStep['step'], summary: string) => SentinelTraceStep,
): void {
  // 1. Library static call `Lib.fn(args...)` or `using`-style `x.fn(args...)`
  const memberCall = /^([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(([\s\S]*)\)$/.exec(stmtText);
  if (memberCall) {
    const [, receiver, method, rawArgs] = memberCall;
    const args = rawArgs.trim() ? splitTopLevel(rawArgs).map((a) => a.trim()) : [];
    const lib = ctx.libraries.get(receiver);
    if (lib) {
      const libFn = lib.functions.find((f) => f.kind === 'function' && f.name === method && f.hasBody);
      if (libFn) {
        applyCalleeGuards(libFn, args, env, contract, stateVarMap, fnMap, unresolvedBoundaries, ctx, depth, callDepth + 1, fromBranchMergeVars, makeStep('library-call', `Called library \`${receiver}.${method}\``));
      }
      return;
    }
    // Check `using Lib for T` receiver style (`varName.verifyNonZero()`)
    if (env.has(receiver)) {
      for (const candidateLib of ctx.libraries.values()) {
        const libFn = candidateLib.functions.find((f) => f.kind === 'function' && f.name === method && f.hasBody);
        if (libFn) {
          applyCalleeGuards(libFn, [receiver, ...args], env, contract, stateVarMap, fnMap, unresolvedBoundaries, ctx, depth, callDepth + 1, fromBranchMergeVars, makeStep('library-call', `Called library \`${candidateLib.name}.${method}\` on \`${receiver}\``));
          return;
        }
      }
    }
    if (DYNAMIC_CALL_RE.test(stmtText)) {
      unresolvedBoundaries.push(`external-call:${caller.name}`);
    }
    return;
  }

  // 2. Direct internal/inherited helper call `fnName(args...)`
  const directCall = /^([A-Za-z_$][\w$]*)\s*\(([\s\S]*)\)$/.exec(stmtText);
  if (!directCall) return;
  const [, calleeName, rawArgs] = directCall;
  const callee = fnMap.get(calleeName);
  if (!callee || !callee.hasBody || callee.name === caller.name) return;

  if (isVirtualOverridden(ctx.model, contract.name, callee)) {
    unresolvedBoundaries.push(`virtual-dispatch:${contract.name}.${callee.name}`);
    return;
  }

  const args = rawArgs.trim() ? splitTopLevel(rawArgs).map((a) => a.trim()) : [];
  applyCalleeGuards(callee, args, env, contract, stateVarMap, fnMap, unresolvedBoundaries, ctx, depth, callDepth + 1, fromBranchMergeVars, makeStep('helper-call', `Inlined helper \`${callee.contractName}.${callee.name}\``));
}

function applyCalleeGuards(
  callee: ModelFunction,
  args: string[],
  callerEnv: Env,
  contract: ModelContract,
  stateVarMap: Map<string, ModelState>,
  fnMap: Map<string, ModelFunction>,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  depth: number,
  callDepth: number,
  fromBranchMergeVars: Set<string>,
  callStep: SentinelTraceStep,
): void {
  const fileObj = ctx.model.files.get(callee.file);
  if (!fileObj) return;
  const subEnv = cloneEnv(callerEnv);
  const paramToArg = new Map<string, string>();
  for (let i = 0; i < callee.params.length && i < args.length; i++) {
    const paramName = callee.params[i].name;
    const argId = baseIdentifier(args[i]);
    if (paramName && argId) {
      paramToArg.set(paramName, argId);
      const argVal = callerEnv.get(argId);
      if (argVal) subEnv.set(paramName, { ...argVal, trace: appendTrace(argVal.trace, callStep) });
    }
  }
  const counter = { count: 0, limit: ctx.limits.maxStatementsPerFunction, exhausted: false };
  const bodyNodes = parseBlockStatements(
    fileObj.masked,
    callee.bodyOffset,
    callee.bodyOffset + callee.body.length,
    counter,
  );
  if (counter.exhausted) ctx.budgetExhausted = true;
  const res = executeStatements(
    bodyNodes,
    subEnv,
    contract,
    callee,
    stateVarMap,
    fnMap,
    unresolvedBoundaries,
    ctx,
    depth,
    callDepth,
    fromBranchMergeVars,
  );
  // Propagate storage updates and parameter refinements back to caller environment.
  for (const svName of stateVarMap.keys()) {
    const updated = res.env.get(svName);
    if (updated) callerEnv.set(svName, updated);
  }
  for (const [paramName, argId] of paramToArg) {
    const updated = res.env.get(paramName);
    if (updated && updated.state === 'non-sentinel') {
      callerEnv.set(argId, { ...updated, trace: appendTrace(updated.trace, callStep) });
    }
  }
}

function seedStorageSummaries(
  contract: ModelContract,
  stateVars: ModelState[],
  fns: ModelFunction[],
  ctx: AnalysisContext,
): Map<string, TrackedValue> {
  const storageEnv = new Map<string, TrackedValue>();
  const stateVarMap = new Map(stateVars.map((s) => [s.name, s]));
  const fnMap = new Map(fns.filter((f) => f.kind === 'function').map((f) => [f.name, f]));

  for (const sv of stateVars) {
    const fileObj = ctx.model.files.get(sv.file);
    const loc = fileObj ? lineColumn(fileObj.source, sv.offset) : { line: sv.line, column: 1 };
    const defaultKind = defaultSentinelKindForType(sv.type);
    const origin = sv.contract !== contract.name ? 'inherited-storage' : 'storage';
    // Check inline initializer on the state variable declaration (e.g., `uint256 x = type(uint256).max;`).
    const declSlice = fileObj ? fileObj.masked.slice(sv.offset, fileObj.masked.indexOf(';', sv.offset)) : '';
    const eqIdx = declSlice.indexOf('=');
    if (eqIdx !== -1) {
      const rhs = declSlice.slice(eqIdx + 1).trim();
      const litKind = classifySentinelLiteral(rhs, ctx.sentinelConstants);
      if (litKind) {
        storageEnv.set(sv.name, {
          state: 'definite-sentinel',
          sentinelKind: litKind,
          origin,
          taintedByDynamic: false,
          explicitSentinel: true,
          trace: [
            {
              step: 'declaration',
              file: sv.file,
              line: loc.line,
              column: loc.column,
              contract: sv.contract,
              summary: `State variable \`${sv.name}\` initialized to ${litKind} sentinel`,
            },
          ],
        });
        continue;
      }
      storageEnv.set(sv.name, {
        state: 'non-sentinel',
        origin,
        taintedByDynamic: false,
        explicitSentinel: false,
        trace: [
          {
            step: 'declaration',
            file: sv.file,
            line: loc.line,
            column: loc.column,
            contract: sv.contract,
            summary: `State variable \`${sv.name}\` initialized to non-sentinel value`,
          },
        ],
      });
      continue;
    }

    storageEnv.set(sv.name, {
      state: 'uninitialized',
      sentinelKind: defaultKind,
      origin,
      taintedByDynamic: false,
      explicitSentinel: false,
      trace: [
        {
          step: 'declaration',
          file: sv.file,
          line: loc.line,
          column: loc.column,
          contract: sv.contract,
          summary: `State variable \`${sv.name}\` (${sv.type}) declared in ${sv.contract}`,
        },
      ],
    });
  }

  // Pass 1: Scan constructors and mutating functions to discover explicit storage sentinel writes
  // (e.g., `delete feeRecipient`, `oracle = address(0)`, `rate = type(uint256).max`, or branch-merged writes).
  for (const fn of fns) {
    if ((fn.kind !== 'function' && fn.kind !== 'constructor') || !fn.hasBody) continue;
    const fileObj = ctx.model.files.get(fn.file);
    if (!fileObj) continue;
    const env = cloneEnv(storageEnv);
    for (const p of fn.params) {
      if (!p.name) continue;
      env.set(p.name, {
        state: 'unknown',
        origin: 'parameter',
        taintedByDynamic: false,
        explicitSentinel: false,
        trace: [],
      });
    }
    const counter = { count: 0, limit: ctx.limits.maxStatementsPerFunction, exhausted: false };
    const nodes = parseBlockStatements(
      fileObj.masked,
      fn.bodyOffset,
      fn.bodyOffset + fn.body.length,
      counter,
    );
    if (counter.exhausted) ctx.budgetExhausted = true;
    const localUnresolved: string[] = [];
    // Run without emitting observations in summary pass by temporarily redirecting observations.
    const savedObs = ctx.observations;
    ctx.observations = [];
    const res = executeStatements(
      nodes,
      env,
      contract,
      fn,
      stateVarMap,
      fnMap,
      localUnresolved,
      ctx,
      0,
      0,
      new Set(),
    );
    ctx.observations = savedObs;

    for (const sv of stateVars) {
      const prev = storageEnv.get(sv.name);
      const after = res.env.get(sv.name);
      if (!after || !prev) continue;
      // Only propagate explicit sentinel writes or constructors setting non-sentinel values.
      if (fn.kind === 'constructor' && after.state === 'non-sentinel' && prev.state === 'uninitialized') {
        storageEnv.set(sv.name, after);
      } else if (after.explicitSentinel && (after.state === 'definite-sentinel' || after.state === 'maybe-sentinel')) {
        storageEnv.set(sv.name, {
          ...after,
          state: prev.state === 'non-sentinel' ? 'maybe-sentinel' : after.state,
          explicitSentinel: true,
        });
      }
    }
  }

  return storageEnv;
}

/**
 * Analyzes sentinel value propagation across storage variables, control-flow branches,
 * modifiers, inherited paths, and library boundaries. Never throws.
 */
export function analyzeSentinelFlows(
  input: string | ProjectSource[],
  limitOverrides: Partial<SentinelAnalysisLimits> = {},
): SentinelFlowReport {
  const limits: SentinelAnalysisLimits = { ...DEFAULT_SENTINEL_LIMITS, ...limitOverrides };
  const built = buildProjectModel(input, limits);
  if (!built.ok) {
    return {
      analyzed: false,
      diagnostics: built.diagnostics,
      limitations: [
        'Input could not be parsed into a Solidity project model; sentinel dataflow analysis did not run.',
      ],
      observations: [],
      storageSummaries: {},
      budgetExhausted: false,
    };
  }

  const { model } = built;
  const ctx: AnalysisContext = {
    model,
    limits,
    diagnostics: [...model.diagnostics],
    limitations: [
      'Bounded abstract interpretation over GasGuard normalized Solidity IR (0.6–0.8.x); values from inline assembly, external calls, or unresolved inherited bases are treated conservatively as unknown.',
      'Mapping keys are summarized per mapping declaration rather than per symbolic key expression.',
    ],
    observations: [],
    budgetExhausted: model.truncated,
    sentinelConstants: extractSentinelConstants(model),
    libraries: new Map(
      [...model.contracts.values()].filter((c) => c.kind === 'library').map((c) => [c.name, c]),
    ),
  };

  if (model.truncated) {
    ctx.limitations.push('Project resource limit was exceeded; some files or contracts were omitted.');
  }

  const storageSummaries: Record<string, TrackedValue> = {};
  const concreteContracts = [...model.contracts.values()].filter((c) => c.kind === 'contract');

  for (const contract of concreteContracts) {
    const missing = unresolvedBases(model, contract.name);
    const contractBoundaries: string[] = [];
    if (missing.length > 0) {
      contractBoundaries.push(...missing.map((b) => `unresolved-base:${b}`));
      ctx.limitations.push(
        `${contract.name} inherits unresolved base(s) (${missing.join(', ')}); inherited guards or storage writes in those bases are unknown.`,
      );
    }

    const stateVarMap = stateVarsOf(model, contract.name);
    const stateVars = [...stateVarMap.values()];
    const allFns = functionsOf(model, contract.name);
    const modifiers = collectModifiers(model, contract.name);
    const fnMap = new Map(allFns.filter((f) => f.kind === 'function').map((f) => [f.name, f]));

    const storageEnv = seedStorageSummaries(contract, stateVars, allFns, ctx);
    for (const [k, v] of storageEnv) {
      storageSummaries[`${contract.name}.${k}`] = v;
    }

    // Pass 2: Analyze every function body with modifier pre-guards and storage sentinel summaries.
    for (const fn of allFns) {
      if ((fn.kind !== 'function' && fn.kind !== 'constructor') || !fn.hasBody) continue;
      const fileObj = model.files.get(fn.file);
      if (!fileObj) continue;

      const env = cloneEnv(storageEnv);
      for (const p of fn.params) {
        if (!p.name) continue;
        env.set(p.name, {
          state: 'unknown',
          origin: 'parameter',
          taintedByDynamic: false,
          explicitSentinel: false,
          trace: [],
        });
      }

      const fnBoundaries = [...contractBoundaries];
      const fromBranchMergeVars = new Set<string>();

      // Inline modifier pre-statements before `_`.
      for (const { mod, args } of extractAppliedModifiers(fn, modifiers)) {
        const modFile = model.files.get(mod.file);
        if (!modFile) continue;
        const modStart = mod.bodyOffset;
        const modEnd = mod.bodyOffset + mod.body.length;
        const modBody = modFile.masked.slice(modStart, modEnd);
        const placeholderIdx = modBody.search(/\b_\s*;/);
        const preEnd = placeholderIdx === -1 ? modEnd : modStart + placeholderIdx;
        const modCounter = { count: 0, limit: limits.maxStatementsPerFunction, exhausted: false };
        const modNodes = parseBlockStatements(modFile.masked, modStart, preEnd, modCounter);
        if (modCounter.exhausted) ctx.budgetExhausted = true;

        const modEnv = cloneEnv(env);
        const paramMap = new Map<string, string>();
        for (let i = 0; i < mod.params.length && i < args.length; i++) {
          const pn = mod.params[i].name;
          const argId = baseIdentifier(args[i]);
          if (pn && argId) {
            paramMap.set(pn, argId);
            const av = env.get(argId);
            if (av) modEnv.set(pn, av);
          }
        }
        const savedObs = ctx.observations;
        ctx.observations = [];
        const modRes = executeStatements(
          modNodes,
          modEnv,
          contract,
          mod,
          stateVarMap,
          fnMap,
          fnBoundaries,
          ctx,
          0,
          0,
          new Set(),
        );
        ctx.observations = savedObs;

        const modLoc = lineColumn(modFile.source, mod.offset);
        const modStep: SentinelTraceStep = {
          step: 'modifier-guard',
          file: mod.file,
          line: modLoc.line,
          column: modLoc.column,
          contract: mod.contractName,
          function: mod.name,
          summary: `Applied modifier \`${mod.name}\` guard`,
        };
        for (const svName of stateVarMap.keys()) {
          const updated = modRes.env.get(svName);
          if (updated && updated.state === 'non-sentinel') {
            env.set(svName, { ...updated, trace: appendTrace(updated.trace, modStep) });
          }
        }
        for (const [pn, argId] of paramMap) {
          const updated = modRes.env.get(pn);
          if (updated && updated.state === 'non-sentinel') {
            env.set(argId, { ...updated, trace: appendTrace(updated.trace, modStep) });
          }
        }
      }

      const counter = { count: 0, limit: limits.maxStatementsPerFunction, exhausted: false };
      const nodes = parseBlockStatements(
        fileObj.masked,
        fn.bodyOffset,
        fn.bodyOffset + fn.body.length,
        counter,
      );
      if (counter.exhausted) {
        ctx.budgetExhausted = true;
        const loc = lineColumn(fileObj.source, fn.offset);
        ctx.diagnostics.push({
          level: 'warning',
          code: 'analysis-budget-exhausted',
          message: `Statement limit (${limits.maxStatementsPerFunction}) reached in ${contract.name}.${fn.name}; analysis truncated.`,
          line: loc.line,
        });
        fnBoundaries.push(`statement-cap:${fn.name}`);
      }

      executeStatements(
        nodes,
        env,
        contract,
        fn,
        stateVarMap,
        fnMap,
        fnBoundaries,
        ctx,
        0,
        0,
        fromBranchMergeVars,
      );
    }
  }

  if (ctx.budgetExhausted) {
    ctx.limitations.push('Analysis resource budget was reached; partial results are reported with diagnostics.');
  }

  return {
    analyzed: true,
    diagnostics: ctx.diagnostics,
    limitations: [...new Set(ctx.limitations)],
    observations: ctx.observations,
    storageSummaries,
    budgetExhausted: ctx.budgetExhausted,
  };
}
