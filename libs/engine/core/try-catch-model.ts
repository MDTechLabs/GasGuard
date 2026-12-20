/**
 * try/catch modelling with typed catch branches (issue #1518).
 *
 * Splits a Solidity `try` statement into its catch clauses and classifies each
 * by kind, so analysis can tell `catch Error(string)`, `catch Panic(uint)`,
 * custom-error catches and the low-level `catch (bytes memory)` / bare `catch`
 * apart. Offsets are exact and relative to `baseOffset`.
 */

export type CatchKind = "error" | "panic" | "custom" | "low-level";

export interface CatchClause {
  kind: CatchKind;
  /** Catch type name, e.g. "Error", "Panic", or a custom error name. */
  typeName: string | null;
  start: number;
  end: number;
}

export interface TryCatchModel {
  start: number;
  clauses: CatchClause[];
}

const CATCH_HEAD = /catch\s*(?:([A-Za-z_$][\w$]*)\s*)?\(([^)]*)\)\s*\{|catch\s*\{/g;

function blockEnd(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Models the first `try` statement in `source`, or returns null when there is none. */
export function modelTryCatch(source: string, baseOffset = 0): TryCatchModel | null {
  const tryAt = source.search(/\btry\b/);
  if (tryAt === -1) return null;

  CATCH_HEAD.lastIndex = tryAt;
  const clauses: CatchClause[] = [];
  let match: RegExpExecArray | null;
  while ((match = CATCH_HEAD.exec(source)) !== null) {
    const open = match.index + match[0].length - 1;
    const end = blockEnd(source, open);
    if (end === -1) break;
    const typeName = match[1] ?? null;
    const kind: CatchKind =
      typeName === "Error" ? "error" : typeName === "Panic" ? "panic" : typeName ? "custom" : "low-level";
    clauses.push({ kind, typeName, start: baseOffset + match.index, end: baseOffset + end });
    CATCH_HEAD.lastIndex = end;
  }
  return { start: baseOffset + tryAt, clauses };
}
