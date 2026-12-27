/**
 * solidity-storage-ref — branch- and alias-sensitive Solidity semantic model for
 * tracking local storage references (`Struct storage s`, `T[] storage arr`,
 * `mapping(...) storage m`, and `returns (... storage r)`) across complex
 * assignments, tuple destructuring, control-flow merges, modifiers, inherited
 * contracts, library helpers, and inline assembly slot bindings (ERC-7201 / EIP-2535).
 *
 * Built on GasGuard's normalized `ProjectModel` and `solidity-lite` helpers
 * (never reading project config or executing repository scripts). Pure, bounded,
 * and total: malformed input and resource-limit exhaustion emit structured
 * diagnostics and explicit limitations instead of throwing or silently succeeding.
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
  ProjectLimits,
  ProjectModel,
  ProjectSource,
  buildProjectModel,
  functionsOf,
  stateVarsOf,
  unresolvedBases,
} from './project-model';

export type StorageRefState =
  | 'uninitialized'
  | 'maybe-uninitialized'
  | 'initialized'
  | 'dangling'
  | 'assembly-bound'
  | 'unknown';

export interface StorageRefTraceStep {
  step:
    | 'declaration'
    | 'assignment'
    | 'tuple-assignment'
    | 'alias'
    | 'branch-merge'
    | 'invalidation'
    | 'assembly-slot-bind'
    | 'helper-call'
    | 'library-call'
    | 'dynamic-boundary'
    | 'use';
  file: string;
  line: number;
  column: number;
  contract: string;
  function: string;
  summary: string;
}

export interface TrackedStorageRef {
  name: string;
  declaredType: string;
  isReturnParam: boolean;
  state: StorageRefState;
  /** Backing storage array/mapping variable if known (used to detect pop/delete invalidation). */
  backingCollection?: string;
  /** True when the reference was created by aliasing another storage reference. */
  aliasedFrom?: string;
  taintedByDynamic: boolean;
  trace: StorageRefTraceStep[];
}

export type StorageRefUseKind =
  | 'member-write'
  | 'index-write'
  | 'push-pop-write'
  | 'read-or-deref'
  | 'alias-rhs'
  | 'helper-arg'
  | 'return-uninitialized';

export interface StorageRefObservation {
  contract: string;
  function: string;
  file: string;
  offset: number;
  line: number;
  column: number;
  variable: string;
  useKind: StorageRefUseKind;
  expression: string;
  ref: TrackedStorageRef;
  fromBranchMerge: boolean;
  unresolvedBoundaries: string[];
}

export interface StorageRefLimits extends ProjectLimits {
  maxBranchDepth: number;
  maxCallDepth: number;
  maxStatementsPerFunction: number;
}

export const DEFAULT_STORAGE_REF_LIMITS: StorageRefLimits = {
  ...DEFAULT_LIMITS,
  maxBranchDepth: 16,
  maxCallDepth: 4,
  maxStatementsPerFunction: 400,
};

export interface StorageRefReport {
  analyzed: boolean;
  compilerPragma: string | null;
  diagnostics: Diagnostic[];
  limitations: string[];
  observations: StorageRefObservation[];
  budgetExhausted: boolean;
}

type RefEnv = Map<string, TrackedStorageRef>;

const MAX_TRACE_LENGTH = 16;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function identPattern(name: string): string {
  return `(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`;
}

function appendTrace(
  trace: StorageRefTraceStep[],
  step: StorageRefTraceStep,
): StorageRefTraceStep[] {
  if (trace.length >= MAX_TRACE_LENGTH) return trace;
  const last = trace[trace.length - 1];
  if (last && last.step === step.step && last.line === step.line && last.summary === step.summary) {
    return trace;
  }
  return [...trace, step];
}

/** Lattice join for storage reference initialization states across control-flow merges. */
export function joinStorageRefStates(
  a: StorageRefState,
  b: StorageRefState,
): StorageRefState {
  if (a === b) return a;
  if (a === 'dangling' || b === 'dangling') return 'dangling';
  if (a === 'unknown' || b === 'unknown') {
    if (a === 'uninitialized' || b === 'uninitialized' || a === 'maybe-uninitialized' || b === 'maybe-uninitialized') {
      return 'maybe-uninitialized';
    }
    return 'unknown';
  }
  if (
    a === 'uninitialized' ||
    b === 'uninitialized' ||
    a === 'maybe-uninitialized' ||
    b === 'maybe-uninitialized'
  ) {
    return 'maybe-uninitialized';
  }
  if (a === 'assembly-bound' || b === 'assembly-bound') {
    return 'assembly-bound';
  }
  return 'initialized';
}

function cloneEnv(env: RefEnv): RefEnv {
  const next: RefEnv = new Map();
  for (const [k, v] of env) {
    next.set(k, { ...v, trace: [...v.trace] });
  }
  return next;
}

function joinEnvs(a: RefEnv, b: RefEnv, mergeStep: StorageRefTraceStep): RefEnv {
  const out: RefEnv = new Map();
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const key of keys) {
    const va = a.get(key);
    const vb = b.get(key);
    if (!va && vb) {
      out.set(key, vb);
      continue;
    }
    if (va && !vb) {
      out.set(key, va);
      continue;
    }
    if (!va || !vb) continue;
    const state = joinStorageRefStates(va.state, vb.state);
    const diverged = va.state !== vb.state;
    const baseTrace =
      va.state === 'uninitialized' || va.state === 'maybe-uninitialized' || va.state === 'dangling'
        ? va.trace
        : vb.trace;
    out.set(key, {
      ...va,
      state,
      backingCollection: va.backingCollection ?? vb.backingCollection,
      taintedByDynamic: va.taintedByDynamic || vb.taintedByDynamic,
      trace: diverged ? appendTrace(baseTrace, mergeStep) : baseTrace,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Structured statement parser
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

  if (ch === '{') {
    const close = findMatching(masked, i, '{', '}');
    if (close === -1 || close >= end) {
      return { node: { kind: 'simple', text: masked.slice(i, end).trim(), offset: i }, next: end };
    }
    return {
      node: { kind: 'block', body: parseBlockStatements(masked, i + 1, close, counter), offset: i },
      next: close + 1,
    };
  }

  const uncheckedMatch = /^unchecked\b/.exec(masked.slice(i, end));
  if (uncheckedMatch) {
    const brace = skipWs(masked, i + uncheckedMatch[0].length);
    if (masked[brace] === '{') {
      const close = findMatching(masked, brace, '{', '}');
      if (close !== -1 && close < end) {
        return {
          node: { kind: 'block', body: parseBlockStatements(masked, brace + 1, close, counter), offset: i },
          next: close + 1,
        };
      }
    }
  }

  const asmMatch = /^assembly\b(?:\s*"[^"]*")?(?:\s*\([^)]*\))?/.exec(masked.slice(i, end));
  if (asmMatch) {
    const brace = skipWs(masked, i + asmMatch[0].length);
    if (masked[brace] === '{') {
      const close = findMatching(masked, brace, '{', '}');
      const stop = close === -1 || close >= end ? end : close + 1;
      return { node: { kind: 'assembly', text: masked.slice(i, stop), offset: i }, next: stop };
    }
  }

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
        return { node: { kind: 'if', cond, thenBranch, elseBranch, offset: i }, next };
      }
    }
  }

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
// Storage reference declaration & complex assignment helpers
// ---------------------------------------------------------------------------------------

const EXPLICIT_STORAGE_DECL_RE =
  /^([A-Za-z_$][\w$.]*(?:\s*\([^)]*\))?(?:\s*\[[^\]]*\])*)\s+storage\s+([A-Za-z_$][\w$]*)(?:\s*=\s*([\s\S]+))?$/;

const IMPLICIT_STRUCT_DECL_RE =
  /^([A-Za-z_$][\w$]*(?:\s*\[\s*\])?)\s+([A-Za-z_$][\w$]*)(?:\s*=\s*([\s\S]+))?$/;

const BUILTIN_VALUE_TYPES = new Set([
  'address',
  'bool',
  'string',
  'bytes',
  'uint',
  'int',
  'uint8',
  'uint16',
  'uint24',
  'uint32',
  'uint40',
  'uint48',
  'uint56',
  'uint64',
  'uint72',
  'uint80',
  'uint88',
  'uint96',
  'uint104',
  'uint112',
  'uint120',
  'uint128',
  'uint160',
  'uint192',
  'uint224',
  'uint256',
  'int8',
  'int16',
  'int24',
  'int32',
  'int64',
  'int128',
  'int256',
  'bytes1',
  'bytes2',
  'bytes4',
  'bytes8',
  'bytes16',
  'bytes20',
  'bytes32',
  'return',
  'revert',
  'delete',
  'emit',
  'new',
]);

function extractCompilerPragma(model: ProjectModel): string | null {
  for (const { masked } of model.files.values()) {
    const m = /\bpragma\s+solidity\s+([^;]+);/.exec(masked);
    if (m) return m[1].trim();
  }
  return null;
}

function isLegacyPre050Pragma(pragma: string | null): boolean {
  if (!pragma) return false;
  const m = /(\d+)\.(\d+)/.exec(pragma);
  if (!m) return false;
  return Number(m[1]) === 0 && Number(m[2]) < 5;
}

function collectDeclaredStructs(model: ProjectModel): Set<string> {
  const structs = new Set<string>();
  for (const { masked } of model.files.values()) {
    for (const m of masked.matchAll(/\bstruct\s+([A-Za-z_$][\w$]*)/g)) {
      structs.add(m[1]);
    }
  }
  return structs;
}

function extractReturnStorageRefs(
  fn: ModelFunction,
  contract: ModelContract,
  fileObj: { source: string; masked: string },
): TrackedStorageRef[] {
  const out: TrackedStorageRef[] = [];
  if (!fn.returnsText) return out;
  const loc = lineColumn(fileObj.source, fn.offset);
  for (const rawPart of splitTopLevel(fn.returnsText)) {
    const part = rawPart.trim();
    const m = /^(.+?)\s+storage\s+([A-Za-z_$][\w$]*)$/.exec(part);
    if (!m) continue;
    out.push({
      name: m[2],
      declaredType: m[1].trim(),
      isReturnParam: true,
      state: 'uninitialized',
      taintedByDynamic: false,
      trace: [
        {
          step: 'declaration',
          file: fn.file,
          line: loc.line,
          column: loc.column,
          contract: contract.name,
          function: fn.name,
          summary: `Declared return storage reference \`${m[1].trim()} storage ${m[2]}\``,
        },
      ],
    });
  }
  return out;
}

function extractBackingCollection(rhs: string): string | undefined {
  const m = /^([A-Za-z_$][\w$]*)\s*\[/.exec(rhs.trim());
  return m ? m[1] : undefined;
}

function isBadRefState(state: StorageRefState): boolean {
  return state === 'uninitialized' || state === 'maybe-uninitialized' || state === 'dangling';
}

interface AnalysisContext {
  model: ProjectModel;
  limits: StorageRefLimits;
  compilerPragma: string | null;
  legacyPre050: boolean;
  structs: Set<string>;
  libraries: Map<string, ModelContract>;
  diagnostics: Diagnostic[];
  limitations: string[];
  observations: StorageRefObservation[];
  budgetExhausted: boolean;
}

function recordObservation(
  ctx: AnalysisContext,
  contract: ModelContract,
  fn: ModelFunction,
  offset: number,
  ref: TrackedStorageRef,
  useKind: StorageRefUseKind,
  expression: string,
  fromBranchMerge: boolean,
  unresolvedBoundaries: string[],
): void {
  const fileObj = ctx.model.files.get(fn.file);
  if (!fileObj) return;
  const loc = lineColumn(fileObj.source, offset);
  const trace = appendTrace(ref.trace, {
    step: 'use',
    file: fn.file,
    line: loc.line,
    column: loc.column,
    contract: contract.name,
    function: fn.name,
    summary: `Used \`${ref.name}\` (${ref.state}) at ${useKind}`,
  });
  ctx.observations.push({
    contract: contract.name,
    function: fn.name,
    file: fn.file,
    offset,
    line: loc.line,
    column: loc.column,
    variable: ref.name,
    useKind,
    expression: expression.slice(0, 140),
    ref: { ...ref, trace },
    fromBranchMerge: fromBranchMerge || ref.trace.some((s) => s.step === 'branch-merge'),
    unresolvedBoundaries: [...unresolvedBoundaries],
  });
}

function evaluateRhsForStorageRef(
  rhs: string,
  env: RefEnv,
  stateVarNames: Set<string>,
  fnMap: Map<string, ModelFunction>,
  contract: ModelContract,
  fn: ModelFunction,
  offset: number,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  step: StorageRefTraceStep,
): {
  state: StorageRefState;
  backingCollection?: string;
  aliasedFrom?: string;
  taintedByDynamic: boolean;
  trace: StorageRefTraceStep[];
} {
  const trimmed = rhs.trim();

  // Direct alias from another tracked storage reference: `s2 = s1` or `s2 = s1.sub`
  const baseMatch = /^([A-Za-z_$][\w$]*)/.exec(trimmed);
  if (baseMatch && env.has(baseMatch[1])) {
    const srcRef = env.get(baseMatch[1])!;
    if (isBadRefState(srcRef.state)) {
      recordObservation(
        ctx,
        contract,
        fn,
        offset,
        srcRef,
        'alias-rhs',
        trimmed,
        srcRef.trace.some((s) => s.step === 'branch-merge'),
        unresolvedBoundaries,
      );
    }
    return {
      state: srcRef.state,
      backingCollection: srcRef.backingCollection,
      aliasedFrom: srcRef.name,
      taintedByDynamic: srcRef.taintedByDynamic,
      trace: appendTrace(srcRef.trace, { ...step, step: 'alias' }),
    };
  }

  // Storage state variable / mapping / array reference: `items[id]`, `user.profile`, `arr.push()`
  if (baseMatch && stateVarNames.has(baseMatch[1])) {
    return {
      state: 'initialized',
      backingCollection: extractBackingCollection(trimmed),
      taintedByDynamic: false,
      trace: [step],
    };
  }

  // Internal/inherited storage-getter helper call (e.g., `_getStorage()`)
  const callMatch = /^([A-Za-z_$][\w$]*)\s*\(/.exec(trimmed);
  if (callMatch && fnMap.has(callMatch[1])) {
    const callee = fnMap.get(callMatch[1])!;
    const returnsStorage = /\bstorage\b/.test(callee.returnsText);
    if (returnsStorage) {
      return {
        state: 'initialized',
        taintedByDynamic: false,
        trace: [
          {
            ...step,
            step: 'helper-call',
            summary: `Initialized from storage-returning helper \`${callee.contractName}.${callee.name}()\``,
          },
        ],
      };
    }
  }

  // Library storage-getter call (e.g., `LibStorage.layout()`)
  const libCallMatch = /^([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(trimmed);
  if (libCallMatch && ctx.libraries.has(libCallMatch[1])) {
    return {
      state: 'initialized',
      taintedByDynamic: false,
      trace: [
        {
          ...step,
          step: 'library-call',
          summary: `Initialized from library \`${libCallMatch[1]}.${libCallMatch[2]}()\``,
        },
      ],
    };
  }

  // Fallback for unresolved expression / base getter
  if (trimmed.includes('(')) {
    return {
      state: 'unknown',
      taintedByDynamic: true,
      trace: [
        {
          ...step,
          step: 'dynamic-boundary',
          summary: `Assigned from unresolved call \`${trimmed.slice(0, 60)}\``,
        },
      ],
    };
  }

  return {
    state: 'initialized',
    backingCollection: extractBackingCollection(trimmed),
    taintedByDynamic: false,
    trace: [step],
  };
}

function checkRefUsesInExpression(
  text: string,
  env: RefEnv,
  contract: ModelContract,
  fn: ModelFunction,
  offset: number,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  mergedVars: Set<string>,
): void {
  for (const [name, ref] of env) {
    if (!isBadRefState(ref.state)) continue;
    const isMerged = mergedVars.has(name);
    const idPat = identPattern(name);

    // 1. `ref.push(...)` or `ref.pop()`
    if (new RegExp(`${idPat}\\s*\\.\\s*(?:push|pop)\\b`).test(text)) {
      recordObservation(ctx, contract, fn, offset, ref, 'push-pop-write', text, isMerged, unresolvedBoundaries);
      continue;
    }

    // 2. Member write: `ref.field = ...` or `ref.nested.field += ...`
    if (
      new RegExp(
        `${idPat}\\s*(?:\\.[A-Za-z_$][\\w$]*|\\[[^\\]]*\\])+\\s*(?:[-+*/%|&^]|<<|>>)?=(?![=>])`,
      ).test(text)
    ) {
      const kind: StorageRefUseKind = new RegExp(`${idPat}\\s*\\[`).test(text)
        ? 'index-write'
        : 'member-write';
      recordObservation(ctx, contract, fn, offset, ref, kind, text, isMerged, unresolvedBoundaries);
      continue;
    }

    // 3. Passed as argument to a helper or library call: `fn(ref)` or `ref.helper()`
    if (
      new RegExp(`\\b[A-Za-z_$][\\w$]*\\s*\\([^)]*${idPat}[^)]*\\)`).test(text) ||
      new RegExp(`${idPat}\\s*\\.\\s*[A-Za-z_$][\\w$]*\\s*\\(`).test(text)
    ) {
      recordObservation(ctx, contract, fn, offset, ref, 'helper-arg', text, isMerged, unresolvedBoundaries);
      continue;
    }

    // 4. Member/index read: `x = ref.field` or `return ref.field`
    if (new RegExp(`${idPat}\\s*(?:\\.[A-Za-z_$][\\w$]*|\\[[^\\]]*\\])`).test(text)) {
      recordObservation(ctx, contract, fn, offset, ref, 'read-or-deref', text, isMerged, unresolvedBoundaries);
    }
  }
}

function executeStatements(
  nodes: StmtNode[],
  env: RefEnv,
  contract: ModelContract,
  fn: ModelFunction,
  stateVarNames: Set<string>,
  fnMap: Map<string, ModelFunction>,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  depth: number,
  mergedVars: Set<string>,
): { env: RefEnv; exited: boolean } {
  let cur = env;
  const fileObj = ctx.model.files.get(fn.file);
  if (!fileObj) return { env: cur, exited: false };

  for (const node of nodes) {
    const loc = lineColumn(fileObj.source, node.offset);
    const makeStep = (
      step: StorageRefTraceStep['step'],
      summary: string,
    ): StorageRefTraceStep => ({
      step,
      file: fn.file,
      line: loc.line,
      column: loc.column,
      contract: contract.name,
      function: fn.name,
      summary,
    });

    if (node.kind === 'assembly') {
      // Recognize explicit EIP-7201 / Diamond storage slot binding: `ref.slot := ...`
      let boundAny = false;
      for (const [name, ref] of cur) {
        const idPat = identPattern(name);
        if (new RegExp(`${idPat}\\s*\\.\\s*slot\\s*:=`).test(node.text)) {
          boundAny = true;
          cur.set(name, {
            ...ref,
            state: 'assembly-bound',
            taintedByDynamic: true,
            trace: appendTrace(
              ref.trace,
              makeStep('assembly-slot-bind', `Bound \`${name}.slot\` explicitly inside inline assembly`),
            ),
          });
        } else if (new RegExp(idPat).test(node.text)) {
          unresolvedBoundaries.push(`inline-assembly:${fn.name}@L${loc.line}`);
          cur.set(name, {
            ...ref,
            state: 'unknown',
            taintedByDynamic: true,
            trace: appendTrace(
              ref.trace,
              makeStep('dynamic-boundary', `Inline assembly references \`${name}\` without explicit slot binding`),
            ),
          });
        }
      }
      if (!boundAny) {
        unresolvedBoundaries.push(`inline-assembly:${fn.name}@L${loc.line}`);
      }
      continue;
    }

    if (node.kind === 'block') {
      const res = executeStatements(
        node.body,
        cur,
        contract,
        fn,
        stateVarNames,
        fnMap,
        unresolvedBoundaries,
        ctx,
        depth,
        mergedVars,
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
          message: `Branch depth limit (${ctx.limits.maxBranchDepth}) reached in ${contract.name}.${fn.name}; branch merge analysis truncated.`,
          line: loc.line,
        });
        unresolvedBoundaries.push(`branch-depth-cap:${fn.name}@L${loc.line}`);
        continue;
      }

      const thenRes = executeStatements(
        node.thenBranch,
        cloneEnv(cur),
        contract,
        fn,
        stateVarNames,
        fnMap,
        unresolvedBoundaries,
        ctx,
        depth + 1,
        new Set(mergedVars),
      );
      const elseRes = node.elseBranch
        ? executeStatements(
            node.elseBranch,
            cloneEnv(cur),
            contract,
            fn,
            stateVarNames,
            fnMap,
            unresolvedBoundaries,
            ctx,
            depth + 1,
            new Set(mergedVars),
          )
        : { env: cloneEnv(cur), exited: false };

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

      const merged = joinEnvs(
        thenRes.env,
        elseRes.env,
        makeStep('branch-merge', `Merged storage reference states after \`if (${node.cond.slice(0, 60)})\``),
      );
      for (const [k, v] of merged) {
        if (v.state === 'maybe-uninitialized' && thenRes.env.get(k)?.state !== elseRes.env.get(k)?.state) {
          mergedVars.add(k);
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
      const bodyRes = executeStatements(
        node.body,
        cloneEnv(cur),
        contract,
        fn,
        stateVarNames,
        fnMap,
        unresolvedBoundaries,
        ctx,
        depth + 1,
        new Set(mergedVars),
      );
      const merged = joinEnvs(
        cur,
        bodyRes.env,
        makeStep('branch-merge', `Joined loop entry and body storage reference states`),
      );
      for (const [k, v] of merged) {
        if (v.state === 'maybe-uninitialized' && cur.get(k)?.state !== bodyRes.env.get(k)?.state) {
          mergedVars.add(k);
        }
      }
      cur = merged;
      continue;
    }

    const text = node.text.trim();
    if (!text) continue;

    // 1. Revert / selfdestruct exits without returning storage refs.
    if (/^(?:revert\b|selfdestruct\b)/.test(text)) {
      return { env: cur, exited: true };
    }

    // 2. Return statement: check any returned storage reference or uninitialized named return ref.
    if (/^return\b/.test(text)) {
      const returnExpr = text.slice('return'.length).trim();
      if (returnExpr) {
        checkRefUsesInExpression(returnExpr, cur, contract, fn, node.offset, unresolvedBoundaries, ctx, mergedVars);
        const directRet = /^([A-Za-z_$][\w$]*)$/.exec(returnExpr);
        if (directRet && cur.has(directRet[1])) {
          const r = cur.get(directRet[1])!;
          if (isBadRefState(r.state)) {
            recordObservation(ctx, contract, fn, node.offset, r, 'return-uninitialized', text, mergedVars.has(r.name), unresolvedBoundaries);
          }
        }
      } else {
        for (const r of cur.values()) {
          if (r.isReturnParam && isBadRefState(r.state)) {
            recordObservation(ctx, contract, fn, node.offset, r, 'return-uninitialized', text, mergedVars.has(r.name), unresolvedBoundaries);
          }
        }
      }
      return { env: cur, exited: true };
    }

    // 3. Collection invalidation: `arr.pop()` or `delete arr` invalidates storage refs backed by `arr`!
    const popMatch = /^([A-Za-z_$][\w$]*)\s*\.\s*pop\s*\(\s*\)$/.exec(text);
    const deleteMatch = /^delete\s+([A-Za-z_$][\w$]*)$/.exec(text);
    const invalidatedCollection = popMatch?.[1] ?? deleteMatch?.[1];
    if (invalidatedCollection) {
      for (const [name, ref] of cur) {
        if (ref.backingCollection === invalidatedCollection && ref.state === 'initialized') {
          cur.set(name, {
            ...ref,
            state: 'dangling',
            trace: appendTrace(
              ref.trace,
              makeStep(
                'invalidation',
                `\`${text}\` invalidated backing storage collection \`${invalidatedCollection}\` referenced by \`${name}\``,
              ),
            ),
          });
        }
      }
      continue;
    }

    // 4. Tuple destructuring declaration or assignment: `(Struct storage a, uint256 b) = rhs` or `(a, , b) = rhs`
    if (text.startsWith('(')) {
      const closeParen = findMatching(text, 0, '(', ')');
      if (closeParen !== -1) {
        const after = text.slice(closeParen + 1).trim();
        if (after.startsWith('=')) {
          const lhsTuple = text.slice(1, closeParen);
          const rhsTuple = after.slice(1).trim();
          handleTupleAssignment(lhsTuple, rhsTuple, cur, contract, fn, stateVarNames, fnMap, node.offset, unresolvedBoundaries, ctx, makeStep);
          continue;
        }
      }
    }

    // 5. Explicit local `Type storage var [= rhs]` declaration
    const storageDecl = EXPLICIT_STORAGE_DECL_RE.exec(text);
    if (storageDecl) {
      const [, rawType, varName, rhs] = storageDecl;
      if (rhs !== undefined) {
        const evaluated = evaluateRhsForStorageRef(
          rhs,
          cur,
          stateVarNames,
          fnMap,
          contract,
          fn,
          node.offset,
          unresolvedBoundaries,
          ctx,
          makeStep('assignment', `Initialized \`${varName} = ${rhs.trim().slice(0, 60)}\``),
        );
        cur.set(varName, {
          name: varName,
          declaredType: rawType.trim(),
          isReturnParam: false,
          ...evaluated,
        });
      } else {
        cur.set(varName, {
          name: varName,
          declaredType: rawType.trim(),
          isReturnParam: false,
          state: 'uninitialized',
          taintedByDynamic: false,
          trace: [makeStep('declaration', `Declared uninitialized storage reference \`${rawType.trim()} storage ${varName}\``)],
        });
      }
      continue;
    }

    // 6. Legacy (<0.5.0) implicit storage declaration `Struct s;` without `memory`/`storage`/`calldata`
    if (ctx.legacyPre050 && !/\b(?:memory|calldata)\b/.test(text)) {
      const implicitDecl = IMPLICIT_STRUCT_DECL_RE.exec(text);
      if (implicitDecl) {
        const [, rawType, varName, rhs] = implicitDecl;
        const baseType = rawType.replace(/\[\s*\]/, '').trim();
        if (
          !BUILTIN_VALUE_TYPES.has(baseType) &&
          (ctx.structs.has(baseType) || rawType.includes('[')) &&
          rhs === undefined
        ) {
          cur.set(varName, {
            name: varName,
            declaredType: rawType.trim(),
            isReturnParam: false,
            state: 'uninitialized',
            taintedByDynamic: false,
            trace: [
              makeStep(
                'declaration',
                `Legacy (<0.5.0) implicit storage pointer \`${rawType.trim()} ${varName}\` defaults to slot 0`,
              ),
            ],
          });
          continue;
        }
      }
    }

    // 7. Re-assignment to an existing tracked storage reference: `ref = rhs` (NOT `ref.field = rhs`)
    const reassign = /^([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([\s\S]+)$/.exec(text);
    if (reassign && cur.has(reassign[1])) {
      const [, varName, rhs] = reassign;
      const existing = cur.get(varName)!;
      const evaluated = evaluateRhsForStorageRef(
        rhs,
        cur,
        stateVarNames,
        fnMap,
        contract,
        fn,
        node.offset,
        unresolvedBoundaries,
        ctx,
        makeStep('assignment', `Assigned storage reference \`${varName} = ${rhs.trim().slice(0, 60)}\``),
      );
      cur.set(varName, {
        ...existing,
        ...evaluated,
        trace: appendTrace(existing.trace, evaluated.trace[evaluated.trace.length - 1]!),
      });
      continue;
    }

    // 8. Check uses / writes / dereferences of any uninitialized, maybe-uninitialized, or dangling storage ref!
    checkRefUsesInExpression(text, cur, contract, fn, node.offset, unresolvedBoundaries, ctx, mergedVars);
  }

  return { env: cur, exited: false };
}

function handleTupleAssignment(
  lhsTuple: string,
  rhsTuple: string,
  env: RefEnv,
  contract: ModelContract,
  fn: ModelFunction,
  stateVarNames: Set<string>,
  fnMap: Map<string, ModelFunction>,
  offset: number,
  unresolvedBoundaries: string[],
  ctx: AnalysisContext,
  makeStep: (step: StorageRefTraceStep['step'], summary: string) => StorageRefTraceStep,
): void {
  const lhsSlots = splitTopLevel(lhsTuple).map((s) => s.trim());
  const isLiteralTupleRhs = rhsTuple.startsWith('(') && findMatching(rhsTuple, 0, '(', ')') === rhsTuple.length - 1;
  const rhsSlots = isLiteralTupleRhs
    ? splitTopLevel(rhsTuple.slice(1, -1)).map((s) => s.trim())
    : null;

  for (let i = 0; i < lhsSlots.length; i++) {
    const slot = lhsSlots[i];
    if (!slot) continue; // Skipped tuple element `(, x)`

    const rhsExpr = rhsSlots ? (rhsSlots[i] ?? '') : rhsTuple;

    // Inline storage declaration inside tuple: `(Item storage a, uint256 b) = ...`
    const decl = EXPLICIT_STORAGE_DECL_RE.exec(slot);
    if (decl) {
      const [, rawType, varName] = decl;
      if (!rhsExpr) {
        env.set(varName, {
          name: varName,
          declaredType: rawType.trim(),
          isReturnParam: false,
          state: 'uninitialized',
          taintedByDynamic: false,
          trace: [
            makeStep('tuple-assignment', `Storage reference \`${varName}\` declared in tuple without RHS value`),
          ],
        });
        continue;
      }
      const evaluated = evaluateRhsForStorageRef(
        rhsExpr,
        env,
        stateVarNames,
        fnMap,
        contract,
        fn,
        offset,
        unresolvedBoundaries,
        ctx,
        makeStep('tuple-assignment', `Tuple-assigned \`${varName}\` from \`${rhsExpr.slice(0, 60)}\``),
      );
      env.set(varName, {
        name: varName,
        declaredType: rawType.trim(),
        isReturnParam: false,
        ...evaluated,
      });
      continue;
    }

    // Existing tracked storage reference assigned in tuple: `(ref, count) = (items[id], 1)` or `(ref, ) = (otherRef, 1)`
    if (/^[A-Za-z_$][\w$]*$/.test(slot) && env.has(slot)) {
      const existing = env.get(slot)!;
      if (!rhsExpr) continue;
      const evaluated = evaluateRhsForStorageRef(
        rhsExpr,
        env,
        stateVarNames,
        fnMap,
        contract,
        fn,
        offset,
        unresolvedBoundaries,
        ctx,
        makeStep('tuple-assignment', `Tuple-assigned \`${slot}\` from \`${rhsExpr.slice(0, 60)}\``),
      );
      env.set(slot, {
        ...existing,
        ...evaluated,
        trace: appendTrace(existing.trace, evaluated.trace[evaluated.trace.length - 1]!),
      });
    }
  }
}

/**
 * Analyzes Solidity sources for uninitialized, branch-conditionally initialized,
 * aliased, or dangling storage references in complex assignments. Never throws.
 */
export function analyzeStorageReferences(
  input: string | ProjectSource[],
  limitOverrides: Partial<StorageRefLimits> = {},
): StorageRefReport {
  const limits: StorageRefLimits = { ...DEFAULT_STORAGE_REF_LIMITS, ...limitOverrides };
  const built = buildProjectModel(input, limits);
  if (!built.ok) {
    return {
      analyzed: false,
      compilerPragma: null,
      diagnostics: built.diagnostics,
      limitations: [
        'Input could not be parsed into a Solidity project model; storage reference analysis did not run.',
      ],
      observations: [],
      budgetExhausted: false,
    };
  }

  const { model } = built;
  const compilerPragma = extractCompilerPragma(model);
  const ctx: AnalysisContext = {
    model,
    limits,
    compilerPragma,
    legacyPre050: isLegacyPre050Pragma(compilerPragma),
    structs: collectDeclaredStructs(model),
    libraries: new Map(
      [...model.contracts.values()].filter((c) => c.kind === 'library').map((c) => [c.name, c]),
    ),
    diagnostics: [...model.diagnostics],
    limitations: [
      'Bounded abstract interpretation over GasGuard normalized Solidity IR; explicit inline assembly slot bindings (`ref.slot := ...`) are treated as dynamically bound rather than uninitialized.',
      'External or unresolved helper return values that yield storage pointers are conservatively marked unknown.',
    ],
    observations: [],
    budgetExhausted: model.truncated,
  };

  if (model.truncated) {
    ctx.limitations.push('Project resource limit was exceeded; some files or contracts were omitted.');
  }

  for (const contract of model.contracts.values()) {
    if (contract.kind !== 'contract' && contract.kind !== 'library') continue;

    const missing = unresolvedBases(model, contract.name);
    const contractBoundaries: string[] = [];
    if (missing.length > 0) {
      contractBoundaries.push(...missing.map((b) => `unresolved-base:${b}`));
      ctx.limitations.push(
        `${contract.name} inherits unresolved base(s) (${missing.join(', ')}); inherited storage declarations or helpers may be incomplete.`,
      );
    }

    const stateVarNames = new Set(stateVarsOf(model, contract.name).keys());
    const allFns = functionsOf(model, contract.name);
    const fnMap = new Map(allFns.filter((f) => f.kind === 'function').map((f) => [f.name, f]));

    for (const fn of allFns) {
      if ((fn.kind !== 'function' && fn.kind !== 'constructor') || !fn.hasBody) continue;
      const fileObj = model.files.get(fn.file);
      if (!fileObj) continue;

      const env: RefEnv = new Map();
      // Seed named `returns (... storage ref)` variables as initially uninitialized.
      for (const retRef of extractReturnStorageRefs(fn, contract, fileObj)) {
        env.set(retRef.name, retRef);
      }

      const counter = { count: 0, limit: limits.maxStatementsPerFunction, exhausted: false };
      const nodes = parseBlockStatements(
        fileObj.masked,
        fn.bodyOffset,
        fn.bodyOffset + fn.body.length,
        counter,
      );
      const fnBoundaries = [...contractBoundaries];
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

      const mergedVars = new Set<string>();
      const res = executeStatements(
        nodes,
        env,
        contract,
        fn,
        stateVarNames,
        fnMap,
        fnBoundaries,
        ctx,
        0,
        mergedVars,
      );

      // Implicit fallthrough return of uninitialized named `returns (... storage ref)`.
      if (!res.exited) {
        for (const r of res.env.values()) {
          if (r.isReturnParam && isBadRefState(r.state)) {
            recordObservation(
              ctx,
              contract,
              fn,
              fn.bodyOffset + fn.body.length,
              r,
              'return-uninitialized',
              `implicit return of ${r.name}`,
              mergedVars.has(r.name),
              fnBoundaries,
            );
          }
        }
      }
    }
  }

  if (ctx.budgetExhausted) {
    ctx.limitations.push('Analysis resource budget was reached; partial results are reported with diagnostics.');
  }

  return {
    analyzed: true,
    compilerPragma,
    diagnostics: ctx.diagnostics,
    limitations: [...new Set(ctx.limitations)],
    observations: ctx.observations,
    budgetExhausted: ctx.budgetExhausted,
  };
}
