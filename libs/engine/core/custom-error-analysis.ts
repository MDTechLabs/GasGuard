/**
 * Custom errors in call and revert analysis (issue #1516).
 *
 * Collects `error Name(type arg, ...)` declarations and finds
 * `revert Name(...)` statements that use them, reporting arity mismatches and
 * undeclared errors. Offsets are exact. Comments are masked first.
 */

export interface CustomErrorDecl {
  name: string;
  params: number;
  start: number;
}

export interface RevertUse {
  name: string;
  args: number;
  start: number;
  declared: boolean;
  /** True when the argument count differs from the declaration. */
  arityMismatch: boolean;
}

function mask(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

function countArgs(list: string): number {
  const text = list.trim();
  if (!text) return 0;
  let depth = 0;
  let count = 1;
  for (const ch of text) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "," && depth === 0) count++;
  }
  return count;
}

export function collectCustomErrors(source: string): CustomErrorDecl[] {
  const re = /\berror\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*;/g;
  const masked = mask(source);
  const decls: CustomErrorDecl[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    decls.push({ name: m[1], params: countArgs(m[2]), start: m.index });
  }
  return decls;
}

export function analyzeReverts(source: string): RevertUse[] {
  const masked = mask(source);
  const decls = new Map(collectCustomErrors(source).map((d) => [d.name, d]));
  const re = /\brevert\s+([A-Za-z_$][\w$]*)\s*\(((?:[^()]|\([^()]*\))*)\)\s*;/g;
  const uses: RevertUse[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    const decl = decls.get(m[1]);
    const args = countArgs(m[2]);
    uses.push({
      name: m[1],
      args,
      start: m.index,
      declared: decl !== undefined,
      arityMismatch: decl !== undefined && decl.params !== args,
    });
  }
  return uses;
}
