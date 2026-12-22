/**
 * GG-ASM-ARITH-001 — Assembly blocks that bypass checked arithmetic protections (#1473).
 *
 * Solidity 0.8 checked arithmetic reverts on overflow, underflow and division by zero. The
 * corresponding Yul opcodes (`add`, `sub`, `mul`, `div`, `mod`, `exp`) wrap or return zero
 * instead, so moving arithmetic into an inline assembly block silently drops those protections
 * unless the block (or the enclosing Solidity) re-establishes them.
 *
 * The detector runs on the same normalized source model as `detect-unsafe-assembly`
 * (`prepareSource` + `buildSourceModel`: contracts, effective/inherited functions, modifiers,
 * state variables). For every Yul arithmetic call it then:
 *
 *  1. Resolves operand provenance through `let`/`:=` bindings inside the block: function
 *     parameters and `calldataload` are caller-controlled, `sload`/state variables are
 *     state-derived, literals/constants are provable values, and results of external calls or
 *     user-defined Yul functions are unresolved dynamic values.
 *  2. Looks for a dominating guard: a Solidity `require`/`assert` (or an `if (...) revert`)
 *     before the assembly block relating the operands, a preceding Yul check
 *     (`if lt(a, b) { revert(...) }`, `if iszero(b) { revert(...) }`), or a post-check on the
 *     result (`if lt(result, a) { revert(...) }` for `add`, `div(result, a) == b` for `mul`).
 *     Provably safe shapes are also accepted: identity operands (`mul(x, 1)`, `sub(x, 0)`),
 *     division/modulo by a non-zero literal, small literal computations, and `add`/`mul` of
 *     operands whose Solidity parameters are at most `uint128`/`int128` (their results cannot
 *     reach the 256-bit overflow boundary — `sub` is never exempted this way).
 *  3. Requires sink evidence before reporting: the arithmetic result must reach an
 *     `sstore`/`mstore`/`mstore8` value argument, a `return`, an assignment back to a Solidity
 *     parameter/state/return variable, or a Yul function return variable — following
 *     assignments through the block, including branch merges (`c := add(...)` then
 *     `if { c := sub(...) }` then a sink). Arithmetic whose result is discarded (`pop(...)`),
 *     unused, or only feeds a condition is not reported: syntactic similarity to an unsafe
 *     pattern is not treated as proof.
 *
 * Confidence distinguishes the provable from the unresolved: caller-controlled operands with a
 * sink and no guard are high confidence (severity high for unguarded public/external
 * functions); state-derived operands are medium; operands arriving through external calls,
 * dynamic dispatch or user-defined Yul functions are reported as `unresolved-assembly-arithmetic`
 * at low confidence instead of being asserted unsafe. Contracts whose bases are not defined in
 * the analyzed source add an explicit limitation rather than a guessed conclusion.
 *
 * Supported: Solidity 0.6 - 0.8.x, single source string. Analysis is lexical within each block
 * (no Yul control-flow graph), user-defined Yul functions are not followed, and
 * `addmod`/`mulmod`/bitwise/shift operations are out of scope. Malformed input returns
 * `analyzed: false`; exceeding the block/operation budget adds an `analysis-limit-exceeded`
 * diagnostic and stops instead of failing. No project scripts or configuration are executed.
 * See docs/rules/asm-checked-arithmetic-bypass.md.
 */
import {
  Diagnostic,
  RuleResult,
  SecurityFinding,
  SolFunction,
  findMatching,
  makeFinding,
  prepareSource,
  splitTopLevel,
} from "../lib/solidity-lite";
import { buildSourceModel } from "../lib/solidity-inheritance";
import { findYulFunctionScopes } from "../../../libs/engine/core/yul-function-scopes";
import {
  assemblyBlocks,
  bindings,
  literal,
  yulCalls,
} from "./detect-unsafe-assembly";

export const RULE_ID = "GG-ASM-ARITH-001";

export const LIMITATIONS = [
  "Yul is analyzed lexically within each assembly block: user-defined Yul functions, dynamic dispatch and external calls are unresolved boundaries and downgrade confidence instead of proving safety or safety-from-exploitability.",
  "Guards count when they mention the operand roots with the required comparison (Solidity require/assert or if-revert before the block, preceding Yul if-revert checks, post-checks on the result); guard arithmetic correctness and dominance across branches are approximated, so a check on only one path can hide a finding.",
  "Operand provenance is tracked through let/:= bindings to depth four. Solidity locals other than parameters, cross-function flows and inherited guards in bases not defined in the source are not resolved.",
  "Only add/sub/mul/div/mod/exp are classified; addmod/mulmod and bitwise/shift operations have different overflow semantics and are not reported.",
];

/** Stop scanning after this many assembly blocks (diagnostic emitted, never a crash). */
export const MAX_ASSEMBLY_BLOCKS = 500;
/** Stop scanning after this many Yul arithmetic operations. */
export const MAX_ARITHMETIC_OPS = 5000;

export interface AssemblyCheckedArithmeticResult extends RuleResult {
  /** Number of assembly blocks inspected. */
  blocks: number;
}

const ARITH_OPS = ["add", "sub", "mul", "div", "mod", "exp"] as const;
type ArithOp = (typeof ARITH_OPS)[number];

const SINK_OPS = ["sstore", "mstore", "mstore8", "return"] as const;

const BUILTINS = new Set([
  ...ARITH_OPS,
  "addmod",
  "mulmod",
  "and",
  "or",
  "xor",
  "not",
  "byte",
  "shl",
  "shr",
  "sar",
  "lt",
  "gt",
  "slt",
  "sgt",
  "eq",
  "iszero",
  "keccak256",
  "sha256",
  "ripemd160",
  "mload",
  "mstore",
  "mload8",
  "mstore8",
  "mcopy",
  "sload",
  "sstore",
  "tload",
  "tstore",
  "calldataload",
  "calldatasize",
  "calldatacopy",
  "datacopy",
  "datasize",
  "dataoffset",
  "caller",
  "callvalue",
  "address",
  "origin",
  "gas",
  "gasprice",
  "blockhash",
  "coinbase",
  "timestamp",
  "number",
  "difficulty",
  "prevrandao",
  "chainid",
  "selfbalance",
  "balance",
  "codesize",
  "extcodesize",
  "codecopy",
  "extcodecopy",
  "extcodehash",
  "returndatasize",
  "returndatacopy",
  "pop",
  "revert",
  "return",
  "invalid",
  "selfdestruct",
  "call",
  "staticcall",
  "delegatecall",
  "callcode",
  "create",
  "create2",
  "log0",
  "log1",
  "log2",
  "log3",
  "log4",
  "memoryguard",
  "verbatim",
]);

type Origin =
  | "caller"
  | "calldata"
  | "storage"
  | "memory"
  | "literal"
  | "external"
  | "unknown";

interface OperandContext {
  vars: Map<string, string[]>;
  params: Map<string, string>; // name -> Solidity type text
  stateVars: Set<string>;
  returnVars: Set<string>;
  yulFunctions: Set<string>;
}

const norm = (s: string) => s.replace(/\s+/g, "");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function identifiers(expr: string): string[] {
  const out: string[] = [];
  const re = /(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(expr)) !== null) {
    const after = expr.slice(m.index + m[0].length).trimStart();
    if (after.startsWith("(")) continue; // call name, not a variable reference
    out.push(m[1]);
  }
  return out;
}

function mentions(text: string, name: string): boolean {
  return new RegExp(`(?<![\\w$.])${escapeRe(name)}(?![\\w$])`).test(text);
}

/** Literal value of an expression after resolving single-source let bindings, or null. */
function resolveLiteral(
  expr: string,
  ctx: OperandContext,
  depth = 0,
): number | null {
  const e = expr.trim();
  const lit = literal(e);
  if (lit !== null)
    return /^0x[0-9a-f]+$/.test(e) && e.length > 14 ? null : lit;
  if (depth < 4 && /^[A-Za-z_$][\w$]*$/.test(e) && ctx.vars.has(e)) {
    const vals = ctx.vars.get(e)!.map((r) => resolveLiteral(r, ctx, depth + 1));
    if (vals.length > 0 && vals.every((v) => v === vals[0] && v !== null))
      return vals[0];
  }
  return null;
}

function originsOf(expr: string, ctx: OperandContext, depth = 0): Set<Origin> {
  const e = expr.trim();
  const out = new Set<Origin>();
  if (literal(e) !== null) return out.add("literal");
  if (/\bcaller\s*\(/.test(e)) out.add("caller");
  if (/\bcalldataload\s*\(/.test(e)) out.add("calldata");
  if (/\bsload\s*\(/.test(e)) out.add("storage");
  if (/\bmload\s*\(/.test(e)) out.add("memory");
  if (/\b(?:call|staticcall|delegatecall|callcode|create2?)\s*\(/.test(e))
    out.add("external");
  const callRe = /([A-Za-z_$][\w$]*)\s*\(/g;
  let cm: RegExpExecArray | null;
  while ((cm = callRe.exec(e)) !== null) {
    if (!BUILTINS.has(cm[1])) out.add("unknown"); // user-defined Yul function / unresolved dispatch
  }
  for (const id of identifiers(e)) {
    if (ctx.vars.has(id)) {
      if (depth < 4)
        for (const rhs of ctx.vars.get(id)!)
          for (const o of originsOf(rhs, ctx, depth + 1)) out.add(o);
      else out.add("unknown");
    } else if (ctx.params.has(id)) out.add("caller");
    else if (ctx.stateVars.has(id) || ctx.returnVars.has(id))
      out.add("storage");
    else if (/^[A-Z][A-Z0-9_]+$/.test(id))
      out.add("literal"); // ALL-CAPS constant by convention
    else out.add("unknown");
  }
  return out;
}

/** Function parameters (only) referenced by an expression, following bindings; null if anything else is involved. */
function paramTypesOf(
  expr: string,
  ctx: OperandContext,
  depth = 0,
): Set<string> | null {
  const e = expr.trim();
  if (literal(e) !== null) return new Set();
  if (
    /\b(?:calldataload|sload|mload|call|staticcall|delegatecall|callcode|create2?)\s*\(/.test(
      e,
    )
  )
    return null;
  const callRe = /([A-Za-z_$][\w$]*)\s*\(/g;
  let cm: RegExpExecArray | null;
  while ((cm = callRe.exec(e)) !== null) if (!BUILTINS.has(cm[1])) return null;
  const out = new Set<string>();
  for (const id of identifiers(e)) {
    if (ctx.vars.has(id)) {
      if (depth >= 4) return null;
      for (const rhs of ctx.vars.get(id)!) {
        const inner = paramTypesOf(rhs, ctx, depth + 1);
        if (!inner) return null;
        inner.forEach((t) => out.add(t));
      }
    } else if (ctx.params.has(id)) out.add(ctx.params.get(id)!);
    else if (/^[A-Z][A-Z0-9_]+$/.test(id)) continue;
    else return null;
  }
  return out;
}

const NARROW_INT = /^u?int(8|16|32|64|128)$/;

function literalSafe(
  op: ArithOp,
  a: string,
  b: string,
  ctx: OperandContext,
): boolean {
  const va = resolveLiteral(a, ctx);
  const vb = resolveLiteral(b, ctx);
  switch (op) {
    case "add":
      return (
        vb === 0 ||
        va === 0 ||
        (va !== null && vb !== null && va + vb < Number.MAX_SAFE_INTEGER)
      );
    case "sub":
      return vb === 0 || (va !== null && vb !== null && va >= vb);
    case "mul":
      return (
        va === 0 ||
        va === 1 ||
        vb === 0 ||
        vb === 1 ||
        (va !== null && vb !== null && va * vb < Number.MAX_SAFE_INTEGER)
      );
    case "div":
      return vb === 1 || va === 0 || (vb !== null && vb !== 0);
    case "mod":
      return va === 0 || (vb !== null && vb !== 0);
    case "exp":
      return vb === 0 || vb === 1 || va === 0 || va === 1;
  }
}

/** add/mul of at most-128-bit Solidity parameters cannot overflow a 256-bit Yul word. */
function narrowSafe(
  op: ArithOp,
  a: string,
  b: string,
  ctx: OperandContext,
): boolean {
  if (op !== "add" && op !== "mul") return false;
  const ta = paramTypesOf(a, ctx);
  const tb = paramTypesOf(b, ctx);
  if (!ta || !tb) return false;
  return [...ta, ...tb].every((t) => NARROW_INT.test(t.replace(/\s+/g, "")));
}

/* ------------------------------------------------------------------ */
/* Guards                                                              */
/* ------------------------------------------------------------------ */

interface GuardCondition {
  cond: string;
  negated: boolean;
}

function solidityGuards(prefix: string): GuardCondition[] {
  const out: GuardCondition[] = [];
  const innerOf = (openIdx: number): string => {
    const close = findMatching(prefix, openIdx, "(", ")");
    return close === -1
      ? ""
      : (splitTopLevel(prefix.slice(openIdx + 1, close))[0] ?? "");
  };
  let m: RegExpExecArray | null;
  const reqRe = /\b(?:require|assert)\s*\(/g;
  while ((m = reqRe.exec(prefix)) !== null)
    out.push({ cond: innerOf(m.index + m[0].length - 1), negated: false });
  const ifRe = /\bif\s*\(/g;
  while ((m = ifRe.exec(prefix)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = findMatching(prefix, open, "(", ")");
    if (close === -1) continue;
    // `if (cond) revert ...` / `if (cond) { revert ... }` asserts the negation of cond.
    if (/\brevert\b/.test(prefix.slice(close + 1, close + 161))) {
      out.push({ cond: prefix.slice(open + 1, close), negated: true });
    }
  }
  return out;
}

function negateCondition(cond: string): string {
  // Placeholder-swap every comparison operator to its negation (<= -> >, < -> >=, == -> !=, ...).
  return cond
    .replace(/<=/g, "\u0001")
    .replace(/>=/g, "\u0002")
    .replace(/</g, "\u0003")
    .replace(/>/g, "\u0004")
    .replace(/==/g, "\u0005")
    .replace(/!=/g, "\u0006")
    .replace(/\u0001/g, ">")
    .replace(/\u0002/g, "<")
    .replace(/\u0003/g, ">=")
    .replace(/\u0004/g, "<=")
    .replace(/\u0005/g, "!=")
    .replace(/\u0006/g, "==");
}

function rootsOf(arg: string): string[] {
  return [...new Set(identifiers(arg))];
}

function solidityGuardCovers(
  guards: GuardCondition[],
  op: ArithOp,
  args: string[],
): boolean {
  const [a, b] = args;
  const rootsA = rootsOf(a);
  const rootsB = rootsOf(b);
  const hasTypeMax = (c: string) => /type\s*\(/.test(c) && /\bmax\b/i.test(c);
  return guards.some(({ cond: raw, negated }) => {
    const cond = negated ? negateCondition(raw) : raw;
    const mentionsAny = (roots: string[]) =>
      roots.some((r) => mentions(cond, r));
    const mentionsAll = (roots: string[]) =>
      roots.length > 0 && roots.every((r) => mentions(cond, r));
    switch (op) {
      case "sub":
        return mentionsAll([...rootsA, ...rootsB]) && /(>=|<=|>)/.test(cond);
      case "div":
      case "mod":
        return (
          mentionsAny(rootsB) && /(?:!=\s*0[x0]*\b|>\s*0[x0]*\b)/.test(cond)
        );
      case "add":
        return (
          hasTypeMax(cond) &&
          mentionsAny(rootsA) &&
          mentionsAny(rootsB) &&
          /(<=|<)/.test(cond)
        );
      case "mul":
      case "exp":
        return hasTypeMax(cond) && mentionsAny(rootsA) && mentionsAny(rootsB);
    }
  });
}

/**
 * Preceding Yul check (`if lt(a, b) { revert }`, `if iszero(b) { revert }`) or a post-check on
 * the result (`if lt(result, a) { revert }` for add, `div(result, a) == b` for mul). Returns a
 * human-readable description of the guard found, or null.
 */
function yulGuard(
  text: string,
  callIndex: number,
  op: ArithOp,
  args: string[],
  resultVars: string[],
  callText: string,
): string | null {
  const before = text.slice(0, callIndex);
  const after = text.slice(callIndex);
  const [a, b] = args.map((x) => escapeRe(x.trim()));
  const reverts = String.raw`\{?\s*revert\s*\(`;
  if (op === "sub") {
    for (const pat of [
      new RegExp(String.raw`if\s+lt\s*\(\s*${a}\s*,\s*${b}\s*\)\s*${reverts}`),
      new RegExp(String.raw`if\s+gt\s*\(\s*${b}\s*,\s*${a}\s*\)\s*${reverts}`),
    ])
      if (pat.test(before))
        return pat.source.includes("lt")
          ? `preceding Yul check lt(${args[0]}, ${args[1]}) reverts`
          : `preceding Yul check gt(${args[1]}, ${args[0]}) reverts`;
  }
  if (op === "div" || op === "mod") {
    for (const pat of [
      new RegExp(String.raw`if\s+iszero\s*\(\s*${b}\s*\)\s*${reverts}`),
      new RegExp(String.raw`if\s+eq\s*\(\s*${b}\s*,\s*0x?0+\s*\)\s*${reverts}`),
      new RegExp(String.raw`if\s+eq\s*\(\s*0x?0+\s*,\s*${b}\s*\)\s*${reverts}`),
    ])
      if (pat.test(before))
        return `preceding Yul check divisor ${args[1]} != 0 reverts`;
  }
  if (op === "add") {
    for (const r of [...resultVars, callText]) {
      const rr = escapeRe(r);
      if (
        new RegExp(
          String.raw`if\s+lt\s*\(\s*${rr}\s*,\s*${a}\s*\)\s*${reverts}`,
        ).test(after) ||
        new RegExp(
          String.raw`if\s+lt\s*\(\s*${rr}\s*,\s*${b}\s*\)\s*${reverts}`,
        ).test(after)
      ) {
        return `post-check lt(${r}, operand) reverts on overflow`;
      }
    }
  }
  if (op === "mul") {
    for (const r of resultVars) {
      const rr = escapeRe(r);
      const pats = [
        new RegExp(
          String.raw`if\s+iszero\s*\(\s*eq\s*\(\s*div\s*\(\s*${rr}\s*,\s*${a}\s*\)\s*,\s*${b}\s*\)`,
        ),
        new RegExp(
          String.raw`if\s+iszero\s*\(\s*eq\s*\(\s*div\s*\(\s*${rr}\s*,\s*${b}\s*\)\s*,\s*${a}\s*\)`,
        ),
      ];
      if (pats.some((p) => p.test(after)))
        return `post-check div(${r}, operand) == other operand reverts on overflow`;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Sink flow                                                           */
/* ------------------------------------------------------------------ */

interface SinkHit {
  description: string;
}

function findSink(
  text: string,
  callText: string,
  ctx: OperandContext,
  vars: Map<string, string[]>,
  scopeReturns: Set<string>,
  inYulFunction: string | null,
): SinkHit | null {
  const callNorm = norm(callText);
  const resultVars = [...vars.entries()]
    .filter(([, rhs]) => rhs.some((r) => norm(r).includes(callNorm)))
    .map(([n]) => n);
  // Forward closure: variables derived (through any number of assignments / branch merges) from the result.
  const derived = new Set(resultVars);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, rhsList] of vars) {
      if (derived.has(name)) continue;
      if (
        rhsList.some((rhs) => identifiers(rhs).some((id) => derived.has(id)))
      ) {
        derived.add(name);
        grew = true;
      }
    }
  }

  // Assignment back to a Solidity variable (parameter, state variable, named return) or a Yul return variable.
  const assignRe = /(?<![\w$.])((?:let\s+)?)([A-Za-z_$][\w$]*)\s*:=/g;
  let m: RegExpExecArray | null;
  while ((m = assignRe.exec(text)) !== null) {
    const target = m[2];
    const isLet = !!m[1];
    const afterAssign = m.index + m[0].length;
    const start =
      afterAssign + (text.slice(afterAssign).match(/^\s*/)?.[0].length ?? 0);
    const head = /^[\w$.]+/.exec(text.slice(start));
    if (!head) continue;
    let end = start + head[0].length;
    const open = text.slice(end).match(/^\s*\(/);
    if (open) {
      const close = findMatching(text, end + open[0].length - 1, "(", ")");
      if (close !== -1) end = close + 1;
    }
    if (!norm(text.slice(start, end)).includes(callNorm)) continue;
    if (scopeReturns.has(target) && inYulFunction)
      return {
        description: `Yul function ${inYulFunction} return variable ${target}`,
      };
    if (
      !isLet &&
      (ctx.params.has(target) ||
        ctx.stateVars.has(target) ||
        ctx.returnVars.has(target))
    ) {
      return { description: `assignment to Solidity variable ${target}` };
    }
  }

  for (const sink of yulCalls(text, [...SINK_OPS])) {
    const valueArgs =
      sink.name === "sstore" ||
      sink.name === "mstore" ||
      sink.name === "mstore8"
        ? [sink.args[1] ?? ""]
        : sink.args;
    for (const arg of valueArgs) {
      if (norm(arg).includes(callNorm))
        return { description: `${sink.name}(${sink.args.join(", ")})` };
      if (identifiers(arg).some((id) => derived.has(id)))
        return { description: `${sink.name}(${sink.args.join(", ")})` };
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Detector                                                            */
/* ------------------------------------------------------------------ */

export function detectAssemblyCheckedArithmeticBypass(
  input: unknown,
): AssemblyCheckedArithmeticResult {
  const prep = prepareSource(input);
  if (!prep.ok)
    return {
      ruleId: RULE_ID,
      analyzed: false,
      findings: [],
      diagnostics: prep.diagnostics,
      blocks: 0,
      limitations: [...LIMITATIONS],
    };
  const { source, masked } = prep.prepared;
  const diagnostics: Diagnostic[] = [...prep.diagnostics];
  const src = buildSourceModel(masked, source, diagnostics);
  const findings: SecurityFinding[] = [];
  const limitations = [...LIMITATIONS];
  const unresolvedBases = [
    ...new Set(
      [...src.contracts.values()].flatMap((model) => model.unresolvedBases),
    ),
  ];
  if (unresolvedBases.length > 0) {
    limitations.push(
      `Unresolved bases (${unresolvedBases.join(", ")}): inherited guards and modifiers defined there are not visible, so findings in derived contracts may depend on unseen code.`,
    );
  }

  let blocks = 0;
  let opsSeen = 0;
  const seen = new Set<string>();

  outer: for (const model of src.contracts.values()) {
    const stateVars = new Set(model.stateVars.map((v) => v.name));
    for (const fn of [
      ...model.functions,
      ...model.modifiers.values(),
    ] as SolFunction[]) {
      if (fn.contract !== model.contract.name || !fn.hasBody) continue;
      const paramTypes = new Map(
        fn.params.map((p) => [p.name, p.type] as const).filter(([n]) => !!n),
      );
      const returnVars = new Set(
        fn.returnsText
          ? splitTopLevel(fn.returnsText)
              .map((r) => r.trim().split(/\s+/).pop() ?? "")
              .filter(
                (n) =>
                  /^[A-Za-z_$][\w$]*$/.test(n) &&
                  !/^(u?int\d*|bool|address|bytes\d*|string|memory|storage|calldata|payable)$/.test(
                    n,
                  ),
              )
          : [],
      );
      for (const b of assemblyBlocks(fn.body)) {
        if (blocks >= MAX_ASSEMBLY_BLOCKS) {
          diagnostics.push({
            level: "warning",
            code: "analysis-limit-exceeded",
            message: `Stopped after ${MAX_ASSEMBLY_BLOCKS} assembly blocks; results are partial.`,
          });
          break outer;
        }
        blocks++;
        const text = fn.body.slice(b.open + 1, b.end);
        const prefix = fn.body.slice(0, b.start);
        const guards = solidityGuards(prefix);
        const at = (index: number) => fn.bodyOffset + b.open + 1 + index;
        const vars = bindings(text);
        const scopes = findYulFunctionScopes(text);
        const ctx: OperandContext = {
          vars,
          params: paramTypes,
          stateVars,
          returnVars,
          yulFunctions: new Set(scopes.map((s) => s.name)),
        };

        for (const call of yulCalls(text, [...ARITH_OPS])) {
          if (opsSeen >= MAX_ARITHMETIC_OPS) {
            diagnostics.push({
              level: "warning",
              code: "analysis-limit-exceeded",
              message: `Stopped after ${MAX_ARITHMETIC_OPS} Yul arithmetic operations; results are partial.`,
            });
            break outer;
          }
          opsSeen++;
          const op = call.name as ArithOp;
          const args = call.args;
          if (args.length < 2) continue;
          const [a, b] = args;
          const callText = `${op}(${args.join(", ")})`;
          const scope =
            scopes.find((s) => call.index >= s.start && call.index < s.end) ??
            null;
          const scopeReturns = new Set(scope?.returns ?? []);

          if (literalSafe(op, a, b, ctx) || narrowSafe(op, a, b, ctx)) continue;

          const resultVars = [...vars.entries()]
            .filter(([, rhs]) =>
              rhs.some((r) => norm(r).includes(norm(callText))),
            )
            .map(([n]) => n);
          if (solidityGuardCovers(guards, op, args)) continue;
          if (yulGuard(text, call.index, op, args, resultVars, callText))
            continue;

          const sink = findSink(
            text,
            callText,
            ctx,
            vars,
            scopeReturns,
            scope?.name ?? null,
          );
          if (!sink) continue; // discarded / condition-only arithmetic: not evidence of a bypass

          const origins = new Set<Origin>();
          for (const o of [...originsOf(a, ctx), ...originsOf(b, ctx)])
            origins.add(o);
          const unresolved = origins.has("external") || origins.has("unknown");
          const callerControlled =
            origins.has("caller") || origins.has("calldata");
          const open =
            fn.visibility === "external" || fn.visibility === "public";
          const guardedByModifier = fn.modifiers.length > 0;

          const key = `${at(call.index)}:${op}:${norm(callText)}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const invariant =
            op === "sub"
              ? `${args[0]} >= ${args[1]}`
              : op === "div" || op === "mod"
                ? `${args[1]} != 0`
                : op === "add"
                  ? `${args[0]} + ${args[1]} does not overflow (e.g. post-check lt(result, ${args[0]}))`
                  : op === "mul"
                    ? `${args[0]} * ${args[1]} does not overflow (e.g. post-check div(result, ${args[0]}) == ${args[1]})`
                    : `${args[0]} ^ ${args[1]} does not overflow`;

          const originEvidence = [
            `operand ${args[0]}: ${describeOrigins(originsOf(a, ctx))}`,
            `operand ${args[1]}: ${describeOrigins(originsOf(b, ctx))}`,
          ];

          // Any unresolved operand downgrades the whole operation: without a bound on every
          // operand the wrap is possible but not provable, so it must not be asserted unsafe.
          if (unresolved) {
            findings.push(
              makeFinding(source, at(call.index), {
                ruleId: RULE_ID,
                contract: model.contract.name,
                function: fn.name,
                kind: "unresolved-assembly-arithmetic",
                severity: "medium",
                confidence: "low",
                message: `Yul ${callText} in ${fn.name}() bypasses Solidity checked arithmetic, but its operands arrive through an unresolved boundary (external call, dynamic dispatch or user-defined Yul function), so exploitability is not proven.`,
                severityRationale:
                  "The checked-arithmetic bypass is real, but the unresolved operand provenance prevents a sound conclusion about who can reach overflow; severity medium.",
                confidenceEvidence: [
                  ...originEvidence,
                  `result flows to ${sink.description}`,
                  "no dominating guard found in the Solidity prefix or preceding/following Yul checks",
                  `visibility: ${fn.visibility}; modifiers: ${fn.modifiers.join(", ") || "none"}`,
                ],
                remediation: `Resolve the operand boundary, or add an explicit check that ${invariant}, before the result reaches ${sink.description}; otherwise perform the arithmetic in Solidity checked arithmetic.`,
                details: {
                  operation: op,
                  operands: args,
                  origins: [...origins],
                  sink: sink.description,
                  guarded: false,
                  scope: scope?.name ?? null,
                },
              }),
            );
          } else if (callerControlled) {
            const high = open && !guardedByModifier;
            findings.push(
              makeFinding(source, at(call.index), {
                ruleId: RULE_ID,
                contract: model.contract.name,
                function: fn.name,
                kind: "assembly-checked-arithmetic-bypass",
                severity: high ? "high" : "medium",
                confidence: high ? "high" : "medium",
                message: `Yul ${callText} in ${fn.name}() wraps where Solidity checked arithmetic would revert, and the result flows to ${sink.description} with no guard establishing ${invariant}.`,
                severityRationale: high
                  ? "Caller-controlled operands in an unguarded public/external function let any caller choose values that wrap silently; severity high."
                  : "Caller-controlled operands are present, but the function is internal or modifier-guarded, which limits who can pick the values; severity medium.",
                confidenceEvidence: [
                  ...originEvidence,
                  `result flows to ${sink.description}`,
                  "no dominating guard found: no Solidity require/assert or if-revert before the block covers the operands, and no preceding/post Yul check covers the operation",
                  `visibility: ${fn.visibility}; modifiers: ${fn.modifiers.join(", ") || "none"}`,
                ],
                remediation: `Add a dominating check that ${invariant}, keep the proven-safe pattern in checked Solidity arithmetic, or revert when the Yul result would have reverted (for example a post-check on add/mul).`,
                details: {
                  operation: op,
                  operands: args,
                  origins: [...origins],
                  sink: sink.description,
                  guarded: false,
                  scope: scope?.name ?? null,
                },
              }),
            );
          } else {
            findings.push(
              makeFinding(source, at(call.index), {
                ruleId: RULE_ID,
                contract: model.contract.name,
                function: fn.name,
                kind: "assembly-checked-arithmetic-bypass",
                severity: "medium",
                confidence: "medium",
                message: `Yul ${callText} in ${fn.name}() bypasses Solidity checked arithmetic and the result flows to ${sink.description} with no guard establishing ${invariant}.`,
                severityRationale:
                  "Operands derive from contract state rather than directly from the caller, so wrapping depends on stored values; severity medium.",
                confidenceEvidence: [
                  ...originEvidence,
                  `result flows to ${sink.description}`,
                  "no dominating guard found in the Solidity prefix or preceding/following Yul checks",
                  `visibility: ${fn.visibility}; modifiers: ${fn.modifiers.join(", ") || "none"}`,
                ],
                remediation: `Add a dominating check that ${invariant}, or perform the arithmetic in Solidity checked arithmetic.`,
                details: {
                  operation: op,
                  operands: args,
                  origins: [...origins],
                  sink: sink.description,
                  guarded: false,
                  scope: scope?.name ?? null,
                },
              }),
            );
          }
        }
      }
    }
  }

  return {
    ruleId: RULE_ID,
    analyzed: true,
    findings,
    diagnostics,
    blocks,
    limitations,
  };
}

function describeOrigins(origins: Set<Origin>): string {
  if (origins.size === 0) return "unresolved";
  const labels: Record<Origin, string> = {
    caller: "caller-supplied function parameter",
    calldata: "calldata",
    storage: "storage / state",
    memory: "memory",
    literal: "provable literal/constant",
    external: "external call result (unresolved)",
    unknown: "unresolved dynamic value",
  };
  return [...origins].map((o) => labels[o]).join(", ");
}
