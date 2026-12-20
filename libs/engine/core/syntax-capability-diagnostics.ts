/**
 * Unsupported syntax detection with structured capability diagnostics
 * (issue #1521).
 *
 * Scans Solidity source for constructs the analyzers do not model yet and
 * reports each with a stable code, exact 1-based line/column and a remediation,
 * so unsupported input is visible instead of silently producing partial
 * results. Comments are masked first so commented-out code never reports.
 */

export interface CapabilityDiagnostic {
  code: string;
  message: string;
  remediation: string;
  line: number;
  column: number;
}

interface Capability {
  code: string;
  pattern: RegExp;
  message: string;
  remediation: string;
}

const UNSUPPORTED: Capability[] = [
  {
    code: "CAP_USER_DEFINED_OPERATOR",
    pattern: /\busing\s+\{[^}]*\}\s+for\s+[^;]*\bglobal\b/g,
    message: "User-defined operator bindings are not modelled.",
    remediation: "Findings involving these operators may be incomplete; review them manually.",
  },
  {
    code: "CAP_TRANSIENT_STORAGE",
    pattern: /\b(?:tload|tstore)\s*\(/g,
    message: "Transient storage opcodes are not modelled.",
    remediation: "Storage-cost findings in this function may be incomplete.",
  },
  {
    code: "CAP_INLINE_ASSEMBLY_DIALECT",
    pattern: /\bassembly\s*\(\s*"[^"]+"\s*\)/g,
    message: "Non-default assembly dialects are not modelled.",
    remediation: "Use the default Yul dialect or exclude this block from analysis.",
  },
];

function maskComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "));
}

export function detectUnsupportedSyntax(source: string): CapabilityDiagnostic[] {
  const masked = maskComments(source);
  const diagnostics: CapabilityDiagnostic[] = [];
  for (const cap of UNSUPPORTED) {
    cap.pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = cap.pattern.exec(masked)) !== null) {
      const before = masked.slice(0, match.index);
      const line = before.split("\n").length;
      const column = match.index - (before.lastIndexOf("\n") + 1) + 1;
      diagnostics.push({ code: cap.code, message: cap.message, remediation: cap.remediation, line, column });
    }
  }
  return diagnostics.sort((a, b) => a.line - b.line || a.column - b.column || (a.code < b.code ? -1 : 1));
}
