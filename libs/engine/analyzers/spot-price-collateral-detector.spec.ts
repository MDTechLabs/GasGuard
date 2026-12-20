import * as fs from "fs";
import * as path from "path";
import { normalizeAnalysisResult } from "../core/result-normalizer";
import { SolidityAnalyzer } from "./solidity-analyzer";
import { detectSpotPriceCollateralDependence } from "./spot-price-collateral-detector";

const fixtureDir = path.resolve(__dirname, "../../../tests/rules/fixtures");
const fixture = JSON.parse(
  fs.readFileSync(
    path.join(fixtureDir, "sol-031-spot-price-collateral.json"),
    "utf8",
  ),
) as {
  ruleId: string;
  expectedFindings: Array<{
    kind: string;
    operation: string;
    functionName: string;
    line: number;
  }>;
};
const source = fs.readFileSync(
  path.join(fixtureDir, "sol-031-spot-price-collateral.sol"),
  "utf8",
);

describe("sol-031 spot-price dependence in collateral-sensitive operations", () => {
  it("reports all vulnerable spot-price collateral flows in the fixture", () => {
    const { findings, diagnostics } = detectSpotPriceCollateralDependence(source);

    expect(diagnostics).toEqual([]);
    expect(
      findings.map(({ kind, operation, functionName, line }) => ({
        kind,
        operation,
        functionName,
        line,
      })),
    ).toEqual(fixture.expectedFindings);
  });

  it("does not report Chainlink, Uniswap V3 TWAP, deviation-guarded spot prices, or non-collateral swaps", () => {
    const { findings } = detectSpotPriceCollateralDependence(source);
    const lines = findings.map((f) => f.line);

    // Negative fixtures start at line 106
    expect(lines.filter((l) => l >= 106)).toEqual([]);
  });

  it("ignores spot-price patterns inside comments and string literals", () => {
    const { findings } = detectSpotPriceCollateralDependence(`
      pragma solidity 0.8.24;
      contract CommentOnly {
        function borrow(uint256 amount) external {
          // (uint112 r0, uint112 r1, ) = pair.getReserves();
          string memory note = "pool.slot0()";
          require(amount > 0, note);
        }
      }
    `);

    expect(findings).toEqual([]);
  });

  it("reports explicit diagnostics and skips malformed, unsupported, or non-string input", () => {
    expect(
      detectSpotPriceCollateralDependence("contract Broken { function borrow() {")
        .diagnostics[0],
    ).toContain("unbalanced delimiters");
    expect(
      detectSpotPriceCollateralDependence(
        "pragma solidity ^0.9.0; contract Future {}",
      ).diagnostics[0],
    ).toContain("0.4.x through 0.8.x");
    expect(detectSpotPriceCollateralDependence(null).diagnostics[0]).toContain(
      "requires Solidity source text",
    );
  });

  it("integrates with SolidityAnalyzer and normalized finding output", async () => {
    const analyzer = new SolidityAnalyzer();
    const file = "tests/rules/fixtures/sol-031-spot-price-collateral.sol";
    const rules = Object.fromEntries(
      analyzer.getRules().map(({ id }) => [id, { enabled: id === "sol-031" }]),
    );

    const result = await analyzer.analyze(source, file, { rules });
    const normalized = normalizeAnalysisResult(result);

    expect(result.findings).toHaveLength(fixture.expectedFindings.length);
    expect(result.findings[0]).toMatchObject({
      ruleId: "sol-031",
      location: { file, startLine: 32 },
      metadata: {
        kind: "amm-reserve-spot-price",
        operation: "borrow",
        functionName: "borrow",
        triggeringPath: ["borrow", ".getReserves()"],
        confidenceEvidence: expect.any(Array),
        severityRationale: expect.any(String),
        limitation: expect.any(String),
      },
    });
    expect(normalized.findings).toHaveLength(fixture.expectedFindings.length);
  });
});
