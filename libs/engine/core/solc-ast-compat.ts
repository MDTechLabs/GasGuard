/**
 * Solc release compatibility for AST normalization (issue #1520).
 *
 * Declares the supported solc range and returns structured diagnostics, with
 * remediation, for versions or pragmas outside it, instead of failing
 * silently. Pure and deterministic.
 */

export const SUPPORTED_SOLC_MIN = "0.8.0";
export const SUPPORTED_SOLC_MAX_EXCLUSIVE = "0.9.0";

export interface SolcCompatDiagnostic {
  code: "SOLC_UNPARSEABLE_VERSION" | "SOLC_VERSION_TOO_OLD" | "SOLC_VERSION_TOO_NEW";
  message: string;
  remediation: string;
}

export interface SolcCompatResult {
  supported: boolean;
  version: string | null;
  diagnostics: SolcCompatDiagnostic[];
}

export function parseSolcVersion(input: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(input);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compare(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** Checks a solc version string (e.g. "0.8.24" or "^0.8.20") against the supported range. */
export function checkSolcCompatibility(versionOrPragma: string): SolcCompatResult {
  const parsed = parseSolcVersion(versionOrPragma);
  if (!parsed) {
    return {
      supported: false,
      version: null,
      diagnostics: [
        {
          code: "SOLC_UNPARSEABLE_VERSION",
          message: `Could not read a solc version from "${versionOrPragma.slice(0, 40)}".`,
          remediation: `Use a pragma such as "pragma solidity ^${SUPPORTED_SOLC_MIN};".`,
        },
      ],
    };
  }

  const version = parsed.join(".");
  const diagnostics: SolcCompatDiagnostic[] = [];
  if (compare(parsed, parseSolcVersion(SUPPORTED_SOLC_MIN)!) < 0) {
    diagnostics.push({
      code: "SOLC_VERSION_TOO_OLD",
      message: `solc ${version} is older than the supported minimum ${SUPPORTED_SOLC_MIN}.`,
      remediation: `Upgrade the contract to solc >= ${SUPPORTED_SOLC_MIN}.`,
    });
  } else if (compare(parsed, parseSolcVersion(SUPPORTED_SOLC_MAX_EXCLUSIVE)!) >= 0) {
    diagnostics.push({
      code: "SOLC_VERSION_TOO_NEW",
      message: `solc ${version} is newer than the supported range (< ${SUPPORTED_SOLC_MAX_EXCLUSIVE}).`,
      remediation: "Analyze with a supported solc release or wait for compatibility support.",
    });
  }
  return { supported: diagnostics.length === 0, version, diagnostics };
}
