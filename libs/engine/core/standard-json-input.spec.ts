import {
  STANDARD_JSON_NORMALIZATION_SCHEMA,
  byteOffsetToLineColumn,
  normalizeStandardJsonInput,
  parseRemapping,
  resolveImport,
  sourceIdMap,
} from "./standard-json-input";

const TOKEN = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import {IERC20} from "@oz/token/IERC20.sol";

contract Token is IERC20 {}
`;
const VAULT = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

import "./Token.sol";
import * as Math from "../lib/Math.sol";
// import "./Commented.sol";

/// Vault — non-ASCII comment so byte offsets differ from character offsets: é€
contract Vault {}
`;
const IERC20_SRC = `pragma solidity ^0.8.0;\ninterface IERC20 {}\n`;
const MATH = `pragma solidity ^0.8.0;\nlibrary Math {}\n`;

/** Cross-file project compiled with solc 0.8.19. */
function project(version = "0.8.19") {
  const pragma = (s: string) => s.replace("^0.8.19", `^${version}`);
  return {
    language: "Solidity",
    sources: {
      "src/Vault.sol": { content: pragma(VAULT) },
      "src/Token.sol": { content: pragma(TOKEN) },
      "lib/Math.sol": { content: MATH },
      "lib/openzeppelin/token/IERC20.sol": { content: IERC20_SRC },
    },
    settings: {
      optimizer: { runs: 200, enabled: true },
      evmVersion: "paris",
      remappings: ["@oz/=lib/openzeppelin/", "@oz/=lib/openzeppelin/"],
      outputSelection: { "*": { "*": ["abi"] } },
    },
  };
}

describe("normalizeStandardJsonInput (#1509)", () => {
  it("normalizes a cross-file 0.8.19 project with remappings", () => {
    const r = normalizeStandardJsonInput(project(), { compilerVersion: "0.8.19" });
    expect(r.ok).toBe(true);
    expect(r.schema).toBe(STANDARD_JSON_NORMALIZATION_SCHEMA);
    expect(r.compilerVersion).toBe("0.8.19");
    expect(r.compilerSupported).toBe(true);
    expect(r.diagnostics).toEqual([]);
    // solc assigns source IDs in sorted source unit name order.
    expect(r.sources.map((s) => [s.id, s.name])).toEqual([
      [0, "lib/Math.sol"],
      [1, "lib/openzeppelin/token/IERC20.sol"],
      [2, "src/Token.sol"],
      [3, "src/Vault.sol"],
    ]);
    expect(r.settings).toEqual({
      evmVersion: "paris",
      optimizer: { enabled: true, runs: 200 },
      viaIR: false,
      remappings: [{ context: "", prefix: "@oz/", target: "lib/openzeppelin/", raw: "@oz/=lib/openzeppelin/" }],
      libraries: {},
    });
    expect(r.importGraph).toEqual([
      { from: "src/Token.sol", to: "lib/openzeppelin/token/IERC20.sol" },
      { from: "src/Vault.sol", to: "lib/Math.sol" },
      { from: "src/Vault.sol", to: "src/Token.sol" },
    ]);
    const vault = r.sources[3];
    expect(vault.imports.map((i) => [i.path, i.resolved, i.found, i.line])).toEqual([
      ["./Token.sol", "src/Token.sol", true, 4],
      ["../lib/Math.sol", "lib/Math.sol", true, 5],
    ]);
    expect(r.sources[2].imports[0]).toMatchObject({ path: "@oz/token/IERC20.sol", remapping: "@oz/=lib/openzeppelin/", found: true });
    expect(r.cacheKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it("supports a second compiler version (0.8.24) with the same structure", () => {
    const r = normalizeStandardJsonInput(project("0.8.24"));
    expect(r.ok).toBe(true);
    expect(r.compilerVersion).toBe("0.8.24"); // highest pragma minimum across units
    expect(r.importGraph).toHaveLength(3);
    expect(r.cacheKey).not.toBe(normalizeStandardJsonInput(project(), { compilerVersion: "0.8.19" }).cacheKey);
  });

  it("is deterministic and independent of key order", () => {
    const a = project();
    const b = {
      settings: { remappings: [...a.settings.remappings].reverse(), evmVersion: "paris", optimizer: { enabled: true, runs: 200 } },
      sources: Object.fromEntries(Object.entries(a.sources).reverse()),
      language: "Solidity",
    };
    const ra = normalizeStandardJsonInput(a, { compilerVersion: "0.8.19" });
    const rb = normalizeStandardJsonInput(JSON.stringify(b), { compilerVersion: "0.8.19" });
    expect(rb).toEqual(ra);
    expect(normalizeStandardJsonInput(a, { compilerVersion: "0.8.19" })).toEqual(ra);
  });

  it("preserves content and exact UTF-8 byte offsets for source maps", () => {
    const r = normalizeStandardJsonInput(project(), { compilerVersion: "0.8.19" });
    const vault = r.sources.find((s) => s.name === "src/Vault.sol")!;
    expect(vault.content).toBe(VAULT);
    expect(vault.byteLength).toBe(Buffer.byteLength(VAULT, "utf8"));
    expect(vault.byteLength).toBeGreaterThan(VAULT.length);
    const contractByte = Buffer.byteLength(VAULT.slice(0, VAULT.indexOf("contract Vault")), "utf8");
    expect(byteOffsetToLineColumn(vault, contractByte)).toEqual({ line: 9, column: 1 });
    expect(byteOffsetToLineColumn(vault, vault.byteLength + 1)).toBeNull();
    expect(vault.imports[0].byteOffset).toBe(Buffer.byteLength(VAULT.slice(0, VAULT.indexOf('import "./Token.sol"')), "utf8"));
    expect(sourceIdMap(r).get(3)).toBe("src/Vault.sol");
  });

  it("ignores imports inside comments", () => {
    const r = normalizeStandardJsonInput(project(), { compilerVersion: "0.8.19" });
    expect(r.sources[3].imports.map((i) => i.path)).not.toContain("./Commented.sol");
  });

  it("reports unresolved cross-file imports as warnings with their location", () => {
    const input = project();
    delete (input.sources as Record<string, unknown>)["lib/Math.sol"];
    const r = normalizeStandardJsonInput(input, { compilerVersion: "0.8.19" });
    expect(r.ok).toBe(true);
    expect(r.diagnostics).toEqual([
      expect.objectContaining({ code: "STDJSON_UNRESOLVED_IMPORT", severity: "warning", source: "src/Vault.sol", byteOffset: expect.any(Number) }),
    ]);
  });

  it("applies remapping contexts and the longest prefix like solc", () => {
    const remaps = ["@oz/=lib/oz-v4/", "src/legacy:@oz/=lib/oz-v3/", "@oz/token/=lib/oz-token/"].map((r) => parseRemapping(r)!);
    expect(resolveImport("src/Main.sol", "@oz/access/Ownable.sol", remaps).resolved).toBe("lib/oz-v4/access/Ownable.sol");
    expect(resolveImport("src/legacy/Old.sol", "@oz/access/Ownable.sol", remaps).resolved).toBe("lib/oz-v3/access/Ownable.sol");
    expect(resolveImport("src/Main.sol", "@oz/token/ERC20.sol", remaps).resolved).toBe("lib/oz-token/ERC20.sol");
    expect(resolveImport("a/b/C.sol", "../../D.sol", []).resolved).toBe("D.sol");
    expect(parseRemapping("no-equals-sign")).toBeNull();
  });

  it("returns structured diagnostics for unsupported compiler versions", () => {
    const old = normalizeStandardJsonInput(project(), { compilerVersion: "0.7.6" });
    expect(old.ok).toBe(false);
    expect(old.compilerSupported).toBe(false);
    expect(old.cacheKey).toBeNull();
    expect(old.diagnostics.map((d) => d.code)).toContain("SOLC_VERSION_TOO_OLD");
    expect(old.diagnostics.find((d) => d.code === "SOLC_VERSION_TOO_OLD")!.remediation).toBeTruthy();
    expect(old.diagnostics.map((d) => d.code)).toContain("STDJSON_PRAGMA_MISMATCH");
    expect(normalizeStandardJsonInput(project(), { compilerVersion: "0.9.1" }).diagnostics.map((d) => d.code)).toContain("SOLC_VERSION_TOO_NEW");
  });

  it("rejects malformed and unsupported inputs without throwing", () => {
    const cases: Array<[unknown, string]> = [
      ["{not json", "STDJSON_INVALID_JSON"],
      [42, "STDJSON_NOT_AN_OBJECT"],
      [[], "STDJSON_NOT_AN_OBJECT"],
      [{ language: "Solidity", sources: {} }, "STDJSON_NO_SOURCES"],
      [{ language: "Yul", sources: { "a.yul": { content: "{}" } } }, "STDJSON_UNSUPPORTED_LANGUAGE"],
      [{ language: "Solidity", sources: { "A.sol": { urls: ["https://example.com/A.sol"] } } }, "STDJSON_SOURCE_URLS_UNSUPPORTED"],
      [{ language: "Solidity", sources: { "A.sol": { content: 1 } } }, "STDJSON_SOURCE_WITHOUT_CONTENT"],
      [{ language: "Solidity", sources: { "A.sol": { content: "contract A {}" } }, settings: { remappings: ["bad"] } }, "STDJSON_INVALID_REMAPPING"],
    ];
    for (const [input, code] of cases) {
      let r!: ReturnType<typeof normalizeStandardJsonInput>;
      expect(() => (r = normalizeStandardJsonInput(input, { compilerVersion: "0.8.24" }))).not.toThrow();
      expect(r.ok).toBe(false);
      expect(r.diagnostics.map((d) => d.code)).toContain(code);
      expect(r.diagnostics.every((d) => d.remediation.length > 0)).toBe(true);
    }
  });

  it("warns when no compiler version is known and lists its limitations", () => {
    const r = normalizeStandardJsonInput({ language: "Solidity", sources: { "A.sol": { content: "contract A {}" } } });
    expect(r.ok).toBe(true);
    expect(r.compilerVersion).toBeNull();
    expect(r.cacheKey).toBeNull();
    expect(r.diagnostics.map((d) => d.code)).toEqual(["STDJSON_MISSING_COMPILER_VERSION"]);
    expect(r.limitations.length).toBeGreaterThan(0);
  });
});
