/**
 * solidity-library-layout — interprets the storage layout a Solidity library works with.
 *
 * A library has no storage of its own. It reaches storage in two ways, and this module reports
 * both: structs that callers keep in their own storage and hand over through `storage` pointer
 * parameters, and fixed `bytes32` slot constants used for diamond style storage.
 *
 * For each struct it assigns slots and byte offsets using Solidity's packing rules for value
 * types, mappings, `string`, `bytes` and dynamic arrays. A field of any other type (a nested
 * struct, a fixed-size array, an enum, a user defined type) stops slot assignment for the rest of
 * the struct, marks the layout `complete: false` and adds a diagnostic, so nothing is guessed.
 * Assembly that assigns `.slot` is flagged because the layout then depends on code that is not
 * interpreted here. No compiler or project configuration is read or executed.
 */
import { Diagnostic, SolFunction, extractContracts, extractFunctions, extractStateVars, findMatching, lineColumn, prepareSource } from './solidity-lite';
import { StructuredDiagnostic, compilerDiagnostic, pragmaOf, withRemediation } from './solidity-declarations';

export interface StructField {
  name: string;
  type: string;
  /** Slot number inside the struct, or null once the layout can no longer be computed. */
  slot: number | null;
  /** Byte offset inside the slot (0 for the first item in a slot). */
  offset: number | null;
  /** Size in bytes, or null when unknown. */
  size: number | null;
}

export interface StructLayout {
  name: string;
  line: number;
  fields: StructField[];
  /** Number of slots the struct uses, or null when the layout is incomplete. */
  slots: number | null;
  complete: boolean;
}

export interface StorageAccessor {
  function: string;
  param: string;
  type: string;
  line: number;
  /** True when the body assigns `.slot` in assembly, so the real slot is not known here. */
  assemblySlot: boolean;
}

export interface SlotConstant {
  name: string;
  expression: string;
  line: number;
}

export interface LibraryLayout {
  library: string;
  structs: StructLayout[];
  accessors: StorageAccessor[];
  slotConstants: SlotConstant[];
}

export interface LibraryLayoutResult {
  compiler: string | null;
  libraries: LibraryLayout[];
  diagnostics: StructuredDiagnostic[];
}

/** Size in bytes of a fixed-size value type, or null when it is not one. */
export function valueTypeSize(type: string): number | null {
  const t = type.trim().replace(/\s+/g, ' ');
  let m = /^u?int(\d*)$/.exec(t);
  if (m) {
    const bits = m[1] === '' ? 256 : Number(m[1]);
    return bits >= 8 && bits <= 256 && bits % 8 === 0 ? bits / 8 : null;
  }
  if (t === 'bool') return 1;
  if (t === 'address' || t === 'address payable') return 20;
  m = /^bytes(\d+)$/.exec(t);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 32) return Number(m[1]);
  return null;
}

const OWNS_ONE_SLOT = /^mapping\s*\(|^string$|^bytes$|\[\s*\]$/;

function layoutStruct(name: string, line: number, fields: { type: string; name: string }[], diagnostics: Diagnostic[]): StructLayout {
  let slot = 0;
  let used = 0;
  let complete = true;
  const out: StructField[] = [];
  for (const f of fields) {
    if (!complete) {
      out.push({ ...f, slot: null, offset: null, size: null });
      continue;
    }
    const size = valueTypeSize(f.type);
    if (size !== null) {
      if (used + size > 32) {
        slot++;
        used = 0;
      }
      out.push({ ...f, slot, offset: used, size });
      used += size;
    } else if (OWNS_ONE_SLOT.test(f.type.trim())) {
      if (used > 0) {
        slot++;
        used = 0;
      }
      out.push({ ...f, slot, offset: 0, size: 32 });
      slot++;
    } else {
      complete = false;
      out.push({ ...f, slot: null, offset: null, size: null });
      diagnostics.push({
        level: 'warning',
        code: 'unsupported-field-type',
        message: `${name}.${f.name}: type ${f.type} is not interpreted; later slots of ${name} are unknown.`,
        line,
      });
    }
  }
  return { name, line, fields: out, slots: complete ? slot + (used > 0 ? 1 : 0) : null, complete };
}

/** Interprets the storage layout of every library in a source file. Never throws. */
export function interpretLibraryStorage(input: unknown): LibraryLayoutResult {
  const prepared = prepareSource(input);
  if (!prepared.ok) return { compiler: null, libraries: [], diagnostics: prepared.diagnostics.map(withRemediation) };
  const { source, masked } = prepared.prepared;
  const diagnostics: Diagnostic[] = [...prepared.diagnostics];
  const compiler = pragmaOf(masked);

  const contracts = extractContracts(masked, diagnostics);
  const functions = extractFunctions(masked, source, contracts, diagnostics);
  const stateVars = extractStateVars(masked, source, contracts);

  const libraries: LibraryLayout[] = [];
  for (const lib of contracts.filter((c) => c.kind === 'library')) {
    const structs: StructLayout[] = [];
    const re = /\bstruct\s+([A-Za-z_$][\w$]*)\s*\{/g;
    const region = masked.slice(0, lib.close);
    re.lastIndex = lib.open + 1;
    let m: RegExpExecArray | null;
    while ((m = re.exec(region)) !== null) {
      const open = m.index + m[0].length - 1;
      const close = findMatching(masked, open);
      if (close === -1) {
        diagnostics.push({ level: 'warning', code: 'unterminated-struct', message: `Struct ${m[1]} has no closing brace.`, line: lineColumn(source, m.index).line });
        break;
      }
      const fields = masked
        .slice(open + 1, close)
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => /^([\s\S]*\S)\s+([A-Za-z_$][\w$]*)$/.exec(s))
        .filter((f): f is RegExpExecArray => f !== null)
        .map((f) => ({ type: f[1].trim(), name: f[2] }));
      structs.push(layoutStruct(m[1], lineColumn(source, m.index).line, fields, diagnostics));
      re.lastIndex = close + 1;
    }

    const accessors: StorageAccessor[] = [];
    for (const fn of functions.filter((f: SolFunction) => f.contract === lib.name && f.kind === 'function')) {
      const assemblySlot = /\.slot\s*:=/.test(fn.body);
      for (const p of fn.params.filter((q) => q.location === 'storage')) {
        accessors.push({ function: fn.name, param: p.name, type: p.type, line: fn.line, assemblySlot });
      }
      if (assemblySlot) {
        diagnostics.push({
          level: 'warning',
          code: 'assembly-slot-assignment',
          message: `${lib.name}.${fn.name} assigns .slot in assembly; its storage location is not interpreted.`,
          line: fn.line,
        });
      }
    }

    const slotConstants: SlotConstant[] = [];
    for (const v of stateVars.filter((s) => s.contract === lib.name)) {
      if (!v.constant) {
        diagnostics.push({
          level: 'warning',
          code: 'library-state-variable',
          message: `${lib.name}.${v.name} is a non-constant state variable; libraries cannot own storage.`,
          line: v.line,
        });
        continue;
      }
      if (v.type.trim() !== 'bytes32') continue;
      const end = masked.indexOf(';', v.offset);
      const text = source.slice(v.offset, end === -1 ? source.length : end);
      slotConstants.push({ name: v.name, expression: text.slice(text.indexOf('=') + 1).trim(), line: v.line });
    }

    libraries.push({ library: lib.name, structs, accessors, slotConstants });
  }

  const structured = diagnostics.map(withRemediation);
  const unsupported = compilerDiagnostic(compiler);
  if (unsupported) structured.push(unsupported);
  return { compiler, libraries, diagnostics: structured };
}
