import {
  MAX_ASSEMBLY_BLOCKS,
  detectAssemblyCheckedArithmeticBypass,
} from "../detect-assembly-checked-arithmetic";

const wrap = (
  asm: string,
  opts: {
    header?: string;
    mods?: string;
    params?: string;
    prefix?: string;
  } = {},
) => `pragma solidity ^0.8.20;
contract Vault {
  uint256 balance;
  modifier onlyOwner() { _; }
  function run(${opts.params ?? "uint256 a, uint256 b"}) ${opts.header ?? "external"} ${opts.mods ?? ""} {
    ${opts.prefix ?? ""}
    assembly {
${asm}
    }
  }
}`;
const run = (src: string) => detectAssemblyCheckedArithmeticBypass(src);
const kinds = (src: string) =>
  run(src).findings.map((f) => `${f.kind}:${f.severity}:${f.confidence}`);

describe("detectAssemblyCheckedArithmeticBypass", () => {
  it("flags Yul add flowing to sstore from caller parameters, at a stable location", () => {
    const src = wrap(`      let c := add(a, b)
      sstore(0, c)`);
    const r = run(src);
    expect(r.ruleId).toBe("GG-ASM-ARITH-001");
    expect(r.blocks).toBe(1);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({
      ruleId: "GG-ASM-ARITH-001",
      kind: "assembly-checked-arithmetic-bypass",
      severity: "high",
      confidence: "high",
      contract: "Vault",
      function: "run",
    });
    // Line 8 is the `let c := add(a, b)` line in the fixture above.
    expect(r.findings[0].line).toBe(8);
    expect(r.findings[0].confidenceEvidence.join(" ")).toContain(
      "sstore(0, c)",
    );
    expect(r.findings[0].remediation).toContain("overflow");
    expect(r.limitations?.join(" ")).toContain("user-defined Yul functions");
  });

  it("flags direct-to-sink sub, mul, div and mod without a guard", () => {
    for (const op of ["sub", "mul", "div", "mod"] as const) {
      expect(kinds(wrap(`      sstore(0, ${op}(a, b))`))).toEqual([
        "assembly-checked-arithmetic-bypass:high:high",
      ]);
    }
  });

  it("downgrades severity/confidence for internal or modifier-guarded functions", () => {
    const asm = "      sstore(0, add(a, b))";
    expect(kinds(wrap(asm, { header: "internal" }))).toEqual([
      "assembly-checked-arithmetic-bypass:medium:medium",
    ]);
    expect(kinds(wrap(asm, { mods: "onlyOwner" }))).toEqual([
      "assembly-checked-arithmetic-bypass:medium:medium",
    ]);
  });

  it("flags an assignment back to a Solidity return variable as a sink", () => {
    const src = `pragma solidity ^0.8.20;
contract Vault {
  function run(uint256 a, uint256 b) external returns (uint256 c) {
    assembly {
      c := add(a, b)
    }
  }
}`;
    const r = run(src);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].confidenceEvidence.join(" ")).toContain(
      "assignment to Solidity variable c",
    );
  });

  it("treats state-derived operands as medium confidence, and calldata as caller-controlled", () => {
    const state = wrap(
      `      let bal := sload(0)
      let c := add(bal, 1)
      sstore(1, c)`,
      { header: "internal", params: "" },
    );
    expect(kinds(state)).toEqual([
      "assembly-checked-arithmetic-bypass:medium:medium",
    ]);

    const calldata = wrap(
      `      let c := add(calldataload(0), 1)
      sstore(1, c)`,
      { params: "" },
    );
    expect(kinds(calldata)).toEqual([
      "assembly-checked-arithmetic-bypass:high:high",
    ]);
  });

  it("reports unresolved operands (external call / user-defined Yul function) at low confidence", () => {
    const viaYulFn = wrap(`      function readExternal() -> v { v := sload(1) }
      let ext := readExternal()
      let c := add(ext, a)
      sstore(0, c)`);
    const r = run(viaYulFn);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({
      kind: "unresolved-assembly-arithmetic",
      severity: "medium",
      confidence: "low",
    });

    // A memory value loaded at a known offset is resolved (state-derived), unlike the
    // external-call result above: medium confidence, not unresolved.
    const memory = wrap(
      `      let v := mload(0)
      let c := add(v, 1)
      sstore(0, c)`,
      { params: "address a", header: "internal" },
    );
    expect(kinds(memory)).toEqual([
      "assembly-checked-arithmetic-bypass:medium:medium",
    ]);
  });

  it("covers branch merges: both add and sub reaching one sink are reported", () => {
    const src = wrap(`      let c := add(a, b)
      if gt(a, 100) { c := sub(a, b) }
      sstore(0, c)`);
    const r = run(src);
    expect(r.findings).toHaveLength(2);
    expect(r.findings.map((f) => f.details?.operation)).toEqual(["add", "sub"]);
    expect(r.findings.map((f) => f.line)).toEqual([8, 9]);
  });

  it("does not report arithmetic whose result is discarded or only feeds a condition", () => {
    const discarded = wrap(`      let c := add(a, b)
      pop(c)`);
    expect(kinds(discarded)).toEqual([]);
    const conditionOnly = wrap(`      if gt(add(a, b), 100) { sstore(0, 1) }`);
    expect(kinds(conditionOnly)).toEqual([]);
  });

  it("accepts a dominating Solidity require before the assembly block", () => {
    const sub = wrap("      sstore(0, sub(a, b))", {
      prefix: '    require(a >= b, "underflow");',
    });
    expect(kinds(sub)).toEqual([]);
    const div = wrap("      sstore(0, div(a, b))", {
      prefix: '    require(b != 0, "div0");',
    });
    expect(kinds(div)).toEqual([]);
    const ifRevert = wrap("      sstore(0, sub(a, b))", {
      prefix: '    if (a < b) revert("underflow");',
    });
    expect(kinds(ifRevert)).toEqual([]);
  });

  it("accepts preceding Yul revert guards", () => {
    const sub = wrap(`      if lt(a, b) { revert(0, 0) }
      sstore(0, sub(a, b))`);
    expect(kinds(sub)).toEqual([]);
    const div = wrap(`      if iszero(b) { revert(0, 0) }
      sstore(0, div(a, b))`);
    expect(kinds(div)).toEqual([]);
  });

  it("accepts post-checks on the result for add and mul", () => {
    const add = wrap(`      let c := add(a, b)
      if lt(c, a) { revert(0, 0) }
      sstore(0, c)`);
    expect(kinds(add)).toEqual([]);
    const mul = wrap(`      let c := mul(a, b)
      if iszero(eq(div(c, a), b)) { revert(0, 0) }
      sstore(0, c)`);
    expect(kinds(mul)).toEqual([]);
  });

  it("accepts provably safe literal/identity shapes and boundary values", () => {
    for (const [expr, params] of [
      ["add(1, 2)", ""],
      ["sub(2, 1)", ""],
      ["mul(a, 1)", "uint256 a"],
      ["mul(a, 0)", "uint256 a"],
      ["add(a, 0)", "uint256 a"],
      ["sub(a, 0)", "uint256 a"],
      ["div(a, 1)", "uint256 a"],
      ["div(a, 2)", "uint256 a"],
      ["mod(a, 3)", "uint256 a"],
      ["exp(a, 1)", "uint256 a"],
    ] as const) {
      expect(kinds(wrap(`      sstore(0, ${expr})`, { params }))).toEqual([]);
    }
    // Boundary: a literal underflow is still a bypass of the checked result (2 - ... here 1 - 2 wraps).
    expect(
      kinds(
        wrap("      let c := sub(1, 2)\n      sstore(0, c)", { params: "" }),
      ),
    ).not.toEqual([]);
  });

  it("accepts add/mul of at-most-uint128 parameters (cannot overflow 256 bits) but not sub", () => {
    const narrow = "uint128 a, uint128 b";
    expect(
      kinds(wrap("      sstore(0, add(a, b))", { params: narrow })),
    ).toEqual([]);
    expect(
      kinds(wrap("      sstore(0, mul(a, b))", { params: narrow })),
    ).toEqual([]);
    expect(
      kinds(wrap("      sstore(0, sub(a, b))", { params: narrow })),
    ).toEqual(["assembly-checked-arithmetic-bypass:high:high"]);
    expect(
      kinds(
        wrap("      sstore(0, add(a, b))", { params: "uint256 a, uint128 b" }),
      ),
    ).toEqual(["assembly-checked-arithmetic-bypass:high:high"]);
  });

  it("produces no high-confidence finding for the semantically equivalent checked-Solidity fixture", () => {
    const src = `pragma solidity ^0.8.20;
contract Vault {
  function run(uint256 a, uint256 b) external returns (uint256) {
    return a + b;
  }
}`;
    expect(run(src).findings).toEqual([]);
  });

  it("reports inherited assembly arithmetic once, under the defining contract", () => {
    const src = `pragma solidity ^0.8.20;
contract Base {
  function run(uint256 a, uint256 b) external {
    assembly { sstore(0, add(a, b)) }
  }
}
contract Derived is Base {}`;
    const r = run(src);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].contract).toBe("Base");
    expect(r.findings[0].function).toBe("run");
  });

  it("inspects assembly inside modifiers", () => {
    const src = `pragma solidity ^0.8.20;
contract Guard {
  modifier lock(uint256 a, uint256 b) {
    assembly { sstore(0, add(a, b)) }
    _;
  }
  function run(uint256 a, uint256 b) external lock(a, b) {}
}`;
    const r = run(src);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0].function).toBe("lock");
  });

  it("adds an explicit limitation for unresolved bases", () => {
    const src = `pragma solidity ^0.8.20;
contract Derived is MissingBase {
  function run(uint256 a, uint256 b) external {
    assembly { sstore(0, add(a, b)) }
  }
}`;
    const r = run(src);
    expect(r.findings).toHaveLength(1);
    expect(r.limitations?.join(" ")).toContain(
      "Unresolved bases (MissingBase)",
    );
  });

  it("produces deterministic findings", () => {
    const src = wrap("      sstore(0, add(a, b))\n      sstore(1, sub(a, b))");
    expect(run(src)).toEqual(run(src));
  });

  it("fails safely on malformed or oversized input, and on unbalanced assembly", () => {
    for (const bad of [
      undefined,
      null,
      42,
      {},
      "",
      "   ",
      "not solidity at all",
    ]) {
      const r = run(bad as unknown as string);
      expect(r.analyzed).toBe(false);
      expect(r.findings).toEqual([]);
      expect(r.diagnostics.length).toBeGreaterThan(0);
    }
    const huge = `pragma solidity ^0.8.20; contract A { function f() external {} } ${"x".repeat(1_000_001)}`;
    const hr = run(huge);
    expect(hr.analyzed).toBe(false);
    expect(hr.diagnostics.map((d) => d.code)).toContain("source-too-large");

    expect(() =>
      run("contract A { function f() external { assembly { sstore(0, add(1, "),
    ).not.toThrow();
    const unbalanced = run(
      "contract A { function f() external { assembly { sstore(0, add(1, 2)) ",
    );
    expect(unbalanced.blocks).toBe(0);
    expect(unbalanced.findings).toEqual([]);
  });

  it("stops with a diagnostic instead of failing when the block budget is exceeded", () => {
    const fns = Array.from(
      { length: MAX_ASSEMBLY_BLOCKS + 5 },
      (_, i) =>
        `function f${i}(uint256 a, uint256 b) external { assembly { sstore(0, add(a, b)) } }`,
    ).join("\n");
    const src = `pragma solidity ^0.8.20;\ncontract Many {\n${fns}\n}`;
    const r = run(src);
    expect(r.analyzed).toBe(true);
    expect(r.diagnostics.map((d) => d.code)).toContain(
      "analysis-limit-exceeded",
    );
    expect(r.findings.length).toBeLessThan(MAX_ASSEMBLY_BLOCKS + 5);
  });
});
