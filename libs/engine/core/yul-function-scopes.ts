/**
 * Yul function scopes in inline assembly (issue #1519).
 *
 * Finds `function name(params) -> rets { ... }` definitions inside an
 * assembly block and reports each one's parameter/return names and exact
 * source offsets, so analysis can keep a function's variables in their own
 * scope instead of treating them as part of the enclosing block.
 *
 * Offsets are relative to `baseOffset` (the position of the block in the
 * source file). Braces inside comments or strings are not handled.
 */

export interface YulFunctionScope {
  name: string;
  params: string[];
  returns: string[];
  /** Offset of the `function` keyword. */
  start: number;
  /** Offset just past the closing brace. */
  end: number;
}

const FUNCTION_HEAD = /function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*(?:->\s*([^{]*?))?\s*\{/g;

function names(list: string | undefined): string[] {
  return (list ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function findYulFunctionScopes(assembly: string, baseOffset = 0): YulFunctionScope[] {
  const scopes: YulFunctionScope[] = [];
  FUNCTION_HEAD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FUNCTION_HEAD.exec(assembly)) !== null) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let end = -1;
    for (let i = open; i < assembly.length; i++) {
      if (assembly[i] === "{") depth++;
      else if (assembly[i] === "}" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end === -1) continue; // unbalanced braces: skip rather than guess
    scopes.push({
      name: match[1],
      params: names(match[2]),
      returns: names(match[3]),
      start: baseOffset + match.index,
      end: baseOffset + end,
    });
  }
  return scopes;
}
