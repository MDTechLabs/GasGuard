/**
 * Compiler input normalization for solc standard JSON projects (issue #1509).
 *
 * Turns a solc standard JSON input (`{ language, sources, settings }`) into a
 * deterministic, analyzer-facing description of the project:
 *
 *  - every source unit keeps its exact source unit name and its content is never
 *    rewritten, so solc source maps (UTF-8 byte offsets) stay exact; the result
 *    carries a content hash, the byte length and the byte offset of every line;
 *  - solc source IDs are assigned the way solc assigns them (sorted source unit
 *    names), so `s:l:f` source map entries can be mapped back to a unit;
 *  - imports are resolved like solc resolves them (relative paths against the
 *    importing unit, then the longest matching remapping, honouring remapping
 *    contexts) and each one records its byte offset and the unit it resolves to;
 *  - settings that change compilation output (EVM version, optimizer, viaIR,
 *    remappings, libraries) are normalized into a canonical form and summarized
 *    by the existing compiler cache key.
 *
 * Nothing is fetched, compiled or executed: `urls` entries are reported as
 * unsupported instead of being downloaded. Unsupported or malformed input never
 * throws; it returns structured diagnostics with a remediation.
 *
 * Supported compiler range: the one declared by `solc-ast-compat` (0.8.x).
 */

import { createHash } from "crypto";
import { buildCompilerCacheKey } from "./compiler-cache-key";
import { checkSolcCompatibility, parseSolcVersion } from "./solc-ast-compat";

export const STANDARD_JSON_NORMALIZATION_SCHEMA = "gasguard.standard-json/1";

/** Largest accepted input, in UTF-16 code units of the JSON text or summed source content. */
export const MAX_STANDARD_JSON_SIZE = 20_000_000;

export type StandardJsonDiagnosticCode =
  | "STDJSON_INVALID_JSON"
  | "STDJSON_NOT_AN_OBJECT"
  | "STDJSON_TOO_LARGE"
  | "STDJSON_UNSUPPORTED_LANGUAGE"
  | "STDJSON_NO_SOURCES"
  | "STDJSON_SOURCE_WITHOUT_CONTENT"
  | "STDJSON_SOURCE_URLS_UNSUPPORTED"
  | "STDJSON_INVALID_SOURCE"
  | "STDJSON_INVALID_REMAPPING"
  | "STDJSON_INVALID_SETTING"
  | "STDJSON_UNRESOLVED_IMPORT"
  | "STDJSON_MISSING_COMPILER_VERSION"
  | "STDJSON_PRAGMA_MISMATCH"
  | "SOLC_UNPARSEABLE_VERSION"
  | "SOLC_VERSION_TOO_OLD"
  | "SOLC_VERSION_TOO_NEW";

export interface StandardJsonDiagnostic {
  code: StandardJsonDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  remediation: string;
  /** Source unit name the diagnostic is about, when it concerns one unit. */
  source?: string;
  /** UTF-8 byte offset inside that unit, when known. */
  byteOffset?: number;
}

export interface Remapping {
  /** Remapping context (prefix of the importing unit); empty matches every unit. */
  context: string;
  prefix: string;
  target: string;
  /** The remapping as written, after trimming. */
  raw: string;
}

export interface NormalizedImport {
  /** Import path exactly as written in the source. */
  path: string;
  /** Source unit name the import resolves to (after relative resolution and remappings). */
  resolved: string;
  /** Remapping that was applied, if any. */
  remapping?: string;
  /** True when the resolved unit is one of the input's sources. */
  found: boolean;
  /** UTF-8 byte offset of the `import` keyword in the importing unit. */
  byteOffset: number;
  line: number;
}

export interface NormalizedSourceUnit {
  /** solc source ID (index in sorted source unit name order). */
  id: number;
  /** Source unit name, unchanged. */
  name: string;
  /** Content, byte-for-byte as provided. */
  content: string;
  /** sha256 of the UTF-8 content, hex. */
  contentHash: string;
  byteLength: number;
  /** UTF-8 byte offset at which each line starts; `lineStarts[0] === 0`. */
  lineStarts: number[];
  /** Text of the first `pragma solidity` directive, if any. */
  pragma?: string;
  imports: NormalizedImport[];
}

export interface NormalizedCompilerSettings {
  evmVersion?: string;
  optimizer: { enabled: boolean; runs?: number };
  viaIR: boolean;
  /** Parsed remappings, deduplicated and sorted by their raw form. */
  remappings: Remapping[];
  /** Linked libraries: source unit name -> library name -> address, keys sorted. */
  libraries: Record<string, Record<string, string>>;
}

export interface StandardJsonNormalizationResult {
  schema: typeof STANDARD_JSON_NORMALIZATION_SCHEMA;
  /** False when the input cannot be analyzed (any diagnostic of severity "error"). */
  ok: boolean;
  language: string | null;
  /** Compiler version used for the compatibility check, normalized to x.y.z. */
  compilerVersion: string | null;
  compilerSupported: boolean;
  settings: NormalizedCompilerSettings;
  /** Source units sorted by name; `sources[i].id === i`. */
  sources: NormalizedSourceUnit[];
  /** Directed import edges between units of the input (resolved, found imports only). */
  importGraph: Array<{ from: string; to: string }>;
  /** Cache key over the normalized settings and source hashes; null when not ok. */
  cacheKey: string | null;
  diagnostics: StandardJsonDiagnostic[];
  /** Semantics this normalization does not model. */
  limitations: string[];
}

export interface NormalizeStandardJsonOptions {
  /** Compiler version that will compile the input (e.g. "0.8.24"). Falls back to the units' pragmas. */
  compilerVersion?: string;
}

const LIMITATIONS = [
  "`urls` sources are not downloaded; only inline `content` is normalized.",
  "`keccak256` checksums in the input are carried through but not verified.",
  "Import resolution follows solc's virtual file system rules only; base paths and include paths of the CLI are not applied.",
  "Pragma ranges are compared on their first version only, not as full semver ranges.",
];

// ---------------------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------------------

/** Normalizes a standard JSON input given as a JSON string or an already parsed object. */
export function normalizeStandardJsonInput(
  input: unknown,
  options: NormalizeStandardJsonOptions = {},
): StandardJsonNormalizationResult {
  const diagnostics: StandardJsonDiagnostic[] = [];
  const empty = (): StandardJsonNormalizationResult =>
    finish(null, null, false, emptySettings(), [], [], diagnostics);

  let parsed: unknown = input;
  if (typeof input === "string") {
    if (input.length > MAX_STANDARD_JSON_SIZE) {
      diagnostics.push(error("STDJSON_TOO_LARGE", `Input is larger than ${MAX_STANDARD_JSON_SIZE} characters.`, "Split the project or analyze its sources separately."));
      return empty();
    }
    try {
      parsed = JSON.parse(input);
    } catch (e) {
      diagnostics.push(error("STDJSON_INVALID_JSON", `Input is not valid JSON: ${(e as Error).message}`, "Pass the exact JSON that solc --standard-json receives."));
      return empty();
    }
  }
  if (!isPlainObject(parsed)) {
    diagnostics.push(error("STDJSON_NOT_AN_OBJECT", "Standard JSON input must be an object with `language`, `sources` and optional `settings`.", "Wrap sources as { \"language\": \"Solidity\", \"sources\": { \"A.sol\": { \"content\": \"...\" } } }."));
    return empty();
  }

  const language = typeof parsed.language === "string" ? parsed.language : null;
  if (language !== "Solidity") {
    diagnostics.push(error(
      "STDJSON_UNSUPPORTED_LANGUAGE",
      `Language ${language === null ? "is missing" : `"${language}" is not supported`}; only "Solidity" inputs are normalized.`,
      "Set \"language\": \"Solidity\". Yul and SolidityAST inputs are not supported by the analyzer.",
    ));
  }

  const settings = normalizeSettings(parsed.settings, diagnostics);
  const sources = collectSources(parsed.sources, diagnostics);
  if (sources === null) return finish(language, null, false, settings, [], [], diagnostics);

  const names = new Set(sources.map((s) => s.name));
  const importGraph: Array<{ from: string; to: string }> = [];
  for (const unit of sources) {
    for (const imp of unit.imports) {
      const r = resolveImport(unit.name, imp.path, settings.remappings);
      imp.resolved = r.resolved;
      if (r.remapping) imp.remapping = r.remapping;
      imp.found = names.has(r.resolved);
      if (imp.found) {
        importGraph.push({ from: unit.name, to: r.resolved });
      } else {
        diagnostics.push({
          code: "STDJSON_UNRESOLVED_IMPORT",
          severity: "warning",
          message: `"${imp.path}" in ${unit.name} resolves to "${r.resolved}", which is not one of the input sources.`,
          remediation: "Add the imported file to `sources` or add the remapping that points to it; declarations from it are not analyzed.",
          source: unit.name,
          byteOffset: imp.byteOffset,
        });
      }
    }
  }
  importGraph.sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to));

  const { version, supported } = checkCompiler(options.compilerVersion, sources, diagnostics);
  return finish(language, version, supported, settings, sources, importGraph, diagnostics);
}

/** solc source ID -> source unit name, for reading `s:l:f` source map entries. */
export function sourceIdMap(result: StandardJsonNormalizationResult): Map<number, string> {
  return new Map(result.sources.map((s) => [s.id, s.name]));
}

/** Maps a UTF-8 byte offset in a unit (as used by solc source maps) to a 1-based line and column. */
export function byteOffsetToLineColumn(unit: NormalizedSourceUnit, byteOffset: number): { line: number; column: number } | null {
  if (!Number.isInteger(byteOffset) || byteOffset < 0 || byteOffset > unit.byteLength) return null;
  let lo = 0;
  let hi = unit.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (unit.lineStarts[mid] <= byteOffset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: byteOffset - unit.lineStarts[lo] + 1 };
}

/** Parses one remapping (`[context:]prefix=target`); returns null when it is malformed. */
export function parseRemapping(text: string): Remapping | null {
  const raw = text.trim();
  const eq = raw.indexOf("=");
  if (eq <= 0) return null;
  const left = raw.slice(0, eq);
  const target = raw.slice(eq + 1);
  const colon = left.indexOf(":");
  const context = colon >= 0 ? left.slice(0, colon) : "";
  const prefix = colon >= 0 ? left.slice(colon + 1) : left;
  if (!prefix || /\s/.test(prefix) || /\s/.test(target) || /\s/.test(context)) return null;
  return { context, prefix, target, raw };
}

/** Resolves an import the way solc does: relative paths first, then the longest matching remapping. */
export function resolveImport(importer: string, importPath: string, remappings: Remapping[]): { resolved: string; remapping?: string } {
  let path = importPath;
  if (path.startsWith("./") || path.startsWith("../")) {
    const dir = importer.includes("/") ? importer.slice(0, importer.lastIndexOf("/")) : "";
    path = normalizePath(dir ? `${dir}/${path}` : path);
  }
  let best: Remapping | undefined;
  for (const r of remappings) {
    if (!importer.startsWith(r.context) || !path.startsWith(r.prefix)) continue;
    if (
      !best ||
      r.context.length > best.context.length ||
      (r.context.length === best.context.length && r.prefix.length > best.prefix.length)
    ) {
      best = r;
    }
  }
  if (!best) return { resolved: path };
  return { resolved: best.target + path.slice(best.prefix.length), remapping: best.raw };
}

// ---------------------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------------------

function finish(
  language: string | null,
  compilerVersion: string | null,
  compilerSupported: boolean,
  settings: NormalizedCompilerSettings,
  sources: NormalizedSourceUnit[],
  importGraph: Array<{ from: string; to: string }>,
  diagnostics: StandardJsonDiagnostic[],
): StandardJsonNormalizationResult {
  const ok = !diagnostics.some((d) => d.severity === "error");
  const cacheKey =
    ok && compilerVersion
      ? buildCompilerCacheKey({
          solcVersion: compilerVersion,
          evmVersion: settings.evmVersion,
          optimizer: settings.optimizer,
          viaIR: settings.viaIR,
          remappings: settings.remappings.map((r) => r.raw),
          sources: Object.fromEntries(sources.map((s) => [s.name, s.contentHash])),
        })
      : null;
  return {
    schema: STANDARD_JSON_NORMALIZATION_SCHEMA,
    ok,
    language,
    compilerVersion,
    compilerSupported,
    settings,
    sources,
    importGraph,
    cacheKey,
    diagnostics: [...diagnostics].sort(
      (a, b) => cmp(a.source ?? "", b.source ?? "") || (a.byteOffset ?? -1) - (b.byteOffset ?? -1) || cmp(a.code, b.code) || cmp(a.message, b.message),
    ),
    limitations: [...LIMITATIONS],
  };
}

function emptySettings(): NormalizedCompilerSettings {
  return { optimizer: { enabled: false }, viaIR: false, remappings: [], libraries: {} };
}

function normalizeSettings(raw: unknown, diagnostics: StandardJsonDiagnostic[]): NormalizedCompilerSettings {
  const settings = emptySettings();
  if (raw === undefined) return settings;
  if (!isPlainObject(raw)) {
    diagnostics.push(error("STDJSON_INVALID_SETTING", "`settings` must be an object.", "Remove `settings` or pass an object as solc expects."));
    return settings;
  }
  if (raw.evmVersion !== undefined) {
    if (typeof raw.evmVersion === "string" && raw.evmVersion.trim()) settings.evmVersion = raw.evmVersion.trim();
    else diagnostics.push(warning("STDJSON_INVALID_SETTING", "`settings.evmVersion` must be a non-empty string; ignored.", "Use an EVM version name such as \"paris\" or \"cancun\"."));
  }
  if (raw.optimizer !== undefined) {
    if (isPlainObject(raw.optimizer)) {
      settings.optimizer.enabled = raw.optimizer.enabled === true;
      if (raw.optimizer.runs !== undefined) {
        if (Number.isInteger(raw.optimizer.runs) && (raw.optimizer.runs as number) >= 0) settings.optimizer.runs = raw.optimizer.runs as number;
        else diagnostics.push(warning("STDJSON_INVALID_SETTING", "`settings.optimizer.runs` must be a non-negative integer; ignored.", "Set runs to an integer such as 200."));
      }
    } else {
      diagnostics.push(warning("STDJSON_INVALID_SETTING", "`settings.optimizer` must be an object; ignored.", "Use { \"enabled\": true, \"runs\": 200 }."));
    }
  }
  settings.viaIR = raw.viaIR === true;
  if (raw.remappings !== undefined) {
    if (Array.isArray(raw.remappings)) {
      const byRaw = new Map<string, Remapping>();
      for (const entry of raw.remappings) {
        const parsed = typeof entry === "string" ? parseRemapping(entry) : null;
        if (parsed) byRaw.set(parsed.raw, parsed);
        else diagnostics.push(error("STDJSON_INVALID_REMAPPING", `Remapping ${JSON.stringify(entry)} is not of the form [context:]prefix=target.`, "Fix or remove the remapping; imports that depend on it cannot be resolved."));
      }
      settings.remappings = [...byRaw.values()].sort((a, b) => cmp(a.raw, b.raw));
    } else {
      diagnostics.push(error("STDJSON_INVALID_REMAPPING", "`settings.remappings` must be an array of strings.", "Pass remappings as [\"@oz/=lib/openzeppelin/\"]."));
    }
  }
  if (raw.libraries !== undefined) {
    if (isPlainObject(raw.libraries)) {
      for (const unit of Object.keys(raw.libraries).sort(cmp)) {
        const libs = raw.libraries[unit];
        if (!isPlainObject(libs)) continue;
        settings.libraries[unit] = Object.fromEntries(
          Object.keys(libs).sort(cmp).filter((k) => typeof libs[k] === "string").map((k) => [k, (libs[k] as string).toLowerCase()]),
        );
      }
    } else {
      diagnostics.push(warning("STDJSON_INVALID_SETTING", "`settings.libraries` must be an object; ignored.", "Use { \"File.sol\": { \"Lib\": \"0x...\" } }."));
    }
  }
  return settings;
}

function collectSources(raw: unknown, diagnostics: StandardJsonDiagnostic[]): NormalizedSourceUnit[] | null {
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) {
    diagnostics.push(error("STDJSON_NO_SOURCES", "`sources` is missing or empty.", "Add at least one source unit with inline `content`."));
    return null;
  }
  const units: NormalizedSourceUnit[] = [];
  let total = 0;
  for (const name of Object.keys(raw).sort(cmp)) {
    const entry = raw[name];
    if (!isPlainObject(entry)) {
      diagnostics.push({ ...error("STDJSON_INVALID_SOURCE", `Source "${name}" must be an object with \`content\`.`, "Pass { \"content\": \"...\" } for every source."), source: name });
      continue;
    }
    if (typeof entry.content !== "string") {
      const urls = Array.isArray(entry.urls) && entry.urls.length > 0;
      diagnostics.push({
        ...error(
          urls ? "STDJSON_SOURCE_URLS_UNSUPPORTED" : "STDJSON_SOURCE_WITHOUT_CONTENT",
          urls ? `Source "${name}" is given only by \`urls\`; remote or local files are not read.` : `Source "${name}" has no string \`content\`.`,
          "Inline the file as `content` (for example with solc's --standard-json input produced by your build tool).",
        ),
        source: name,
      });
      continue;
    }
    total += entry.content.length;
    if (total > MAX_STANDARD_JSON_SIZE) {
      diagnostics.push(error("STDJSON_TOO_LARGE", `Source content exceeds ${MAX_STANDARD_JSON_SIZE} characters in total.`, "Split the project or analyze its sources separately."));
      return null;
    }
    units.push(describeUnit(name, entry.content));
  }
  if (units.length === 0) return null;
  // solc assigns source IDs in sorted source unit name order; skipped units still take no ID.
  units.forEach((u, i) => (u.id = i));
  return units;
}

function describeUnit(name: string, content: string): NormalizedSourceUnit {
  const lineStarts = [0];
  let bytes = 0;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < content.length) {
      bytes += 4;
      i++;
    } else {
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
    }
    if (code === 0x0a) lineStarts.push(bytes);
  }
  const masked = maskComments(content);
  const pragma = /pragma\s+solidity\s+([^;]+);/.exec(masked)?.[1].trim();
  const imports: NormalizedImport[] = [];
  const re = /\bimport\s+(?:[^;"']*?\s)?(["'])([^"'\n]+)\1/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    const byteOffset = Buffer.byteLength(content.slice(0, m.index), "utf8");
    imports.push({ path: m[2], resolved: "", found: false, byteOffset, line: lineOf(lineStarts, byteOffset) });
  }
  return {
    id: -1,
    name,
    content,
    contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
    byteLength: bytes,
    lineStarts,
    ...(pragma ? { pragma } : {}),
    imports,
  };
}

function checkCompiler(
  explicit: string | undefined,
  sources: NormalizedSourceUnit[],
  diagnostics: StandardJsonDiagnostic[],
): { version: string | null; supported: boolean } {
  const pragmas = sources.filter((s) => s.pragma);
  // Without an explicit version, the compiler must satisfy every unit, so take the highest pragma minimum.
  const highest = pragmas
    .map((s) => ({ pragma: s.pragma!, v: parseSolcVersion(s.pragma!) }))
    .filter((p) => p.v)
    .sort((a, b) => b.v![0] - a.v![0] || b.v![1] - a.v![1] || b.v![2] - a.v![2])[0];
  const candidate = explicit ?? highest?.pragma ?? pragmas[0]?.pragma;
  if (!candidate) {
    diagnostics.push(warning("STDJSON_MISSING_COMPILER_VERSION", "No compiler version was given and no source has a `pragma solidity`.", "Pass the solc version used by the build (for example \"0.8.24\")."));
    return { version: null, supported: false };
  }
  const compat = checkSolcCompatibility(candidate);
  for (const d of compat.diagnostics) diagnostics.push(error(d.code, d.message, d.remediation));
  if (compat.version) {
    const [major, minor] = parseSolcVersion(compat.version)!;
    for (const s of pragmas) {
      const p = parseSolcVersion(s.pragma!);
      if (p && (p[0] !== major || p[1] !== minor)) {
        diagnostics.push({
          ...warning("STDJSON_PRAGMA_MISMATCH", `${s.name} declares "pragma solidity ${s.pragma}", which does not match compiler ${compat.version}.`, "Compile every unit with a version its pragma accepts."),
          source: s.name,
        });
      }
    }
  }
  return { version: compat.version, supported: compat.supported };
}

/** Replaces comments with spaces, keeping string literals and every offset. */
function maskComments(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    const n = code[i + 1];
    if (c === "/" && n === "/") {
      while (i < code.length && code[i] !== "\n") (out += " "), i++;
    } else if (c === "/" && n === "*") {
      out += "  ";
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) (out += code[i] === "\n" ? "\n" : " "), i++;
      if (i < code.length) (out += "  "), (i += 2);
    } else if (c === '"' || c === "'") {
      out += c;
      i++;
      while (i < code.length && code[i] !== c && code[i] !== "\n") {
        if (code[i] === "\\" && i + 1 < code.length) (out += code[i] + code[i + 1]), (i += 2);
        else (out += code[i]), i++;
      }
      if (i < code.length && code[i] === c) (out += c), i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function lineOf(lineStarts: number[], byteOffset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= byteOffset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function normalizePath(path: string): string {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else out.push("..");
    } else {
      out.push(seg);
    }
  }
  return out.join("/");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function error(code: StandardJsonDiagnosticCode, message: string, remediation: string): StandardJsonDiagnostic {
  return { code, severity: "error", message, remediation };
}

function warning(code: StandardJsonDiagnosticCode, message: string, remediation: string): StandardJsonDiagnostic {
  return { code, severity: "warning", message, remediation };
}
