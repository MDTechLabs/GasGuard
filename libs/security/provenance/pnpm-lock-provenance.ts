import { parse } from "yaml";

interface Lockfile {
  packages?: Record<string, { resolution?: { integrity?: string; tarball?: string } }>;
}

/**
 * Every package `pnpm install --frozen-lockfile` fetches must come from the
 * registry with a sha512 integrity hash. Git and tarball sources are refused.
 */
export function checkPnpmLockProvenance(lockfile: string): string[] {
  const entries = Object.entries((parse(lockfile) as Lockfile | null)?.packages ?? {});
  if (entries.length === 0) return ["lockfile lists no packages"];

  return entries.flatMap(([id, { resolution }]) => {
    if (resolution?.tarball) return [`${id}: installed from a tarball URL`];
    if (!resolution?.integrity?.startsWith("sha512-")) return [`${id}: no sha512 integrity`];
    return [];
  });
}
