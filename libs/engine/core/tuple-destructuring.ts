/**
 * Tuple destructuring normalization (issue #1517).
 *
 * Turns `(uint a, , address b) = f();` or `(x, y) = (y, x);` into one
 * normalized binding per component, in order. Skipped components (empty slots)
 * produce no binding but keep their index, so positions stay stable. Offsets
 * are exact and relative to `baseOffset`.
 */

export interface TupleBinding {
  /** Zero-based position in the tuple. */
  index: number;
  /** Declared type text, or null when assigning to an existing variable. */
  type: string | null;
  name: string;
  start: number;
  end: number;
}

export interface TupleDestructuring {
  bindings: TupleBinding[];
  /** Text of the right-hand side. */
  source: string;
  declaration: boolean;
}

const STATEMENT = /^\s*\(([^)]*)\)\s*=\s*([^;]+);?\s*$/;

export function normalizeTupleDestructuring(statement: string, baseOffset = 0): TupleDestructuring | null {
  const match = STATEMENT.exec(statement);
  if (!match) return null;

  const listStart = statement.indexOf("(") + 1;
  const bindings: TupleBinding[] = [];
  let cursor = 0;
  let declaration = false;

  match[1].split(",").forEach((raw, index) => {
    const start = cursor;
    cursor += raw.length + 1;
    const text = raw.trim();
    if (!text) return; // skipped slot
    const parts = text.split(/\s+/);
    const name = parts[parts.length - 1];
    const type = parts.length > 1 ? parts.slice(0, -1).join(" ") : null;
    if (type) declaration = true;
    const lead = raw.length - raw.trimStart().length;
    bindings.push({
      index,
      type,
      name,
      start: baseOffset + listStart + start + lead,
      end: baseOffset + listStart + start + lead + text.length,
    });
  });

  return { bindings, source: match[2].trim(), declaration };
}
