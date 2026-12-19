/**
 * Compiler cache keys from full compilation settings (issue #1522).
 *
 * Two compilations may reuse a cached result only if every setting that can
 * change the output matches. The key hashes a canonical (sorted-key) JSON form
 * of the settings, so key order never changes the key and a changed optimizer,
 * EVM version, remapping or source hash always does.
 */

import { createHash } from "crypto";

export interface CompilationSettings {
  solcVersion: string;
  evmVersion?: string;
  optimizer?: { enabled: boolean; runs?: number };
  viaIR?: boolean;
  /** Import remappings; order-insensitive. */
  remappings?: string[];
  /** Map of source path to a hash of its content. */
  sources: Record<string, string>;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

export function buildCompilerCacheKey(settings: CompilationSettings): string {
  const normalized = {
    ...settings,
    remappings: [...(settings.remappings ?? [])].sort(),
  };
  return createHash("sha256").update(JSON.stringify(canonical(normalized))).digest("hex");
}
