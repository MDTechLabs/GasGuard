import { describe, expect, it } from "vitest";
import {
  RULE_ID,
  detectTwapObservationWindowManipulation,
} from "../detect-twap-observation-window-manipulation";

const VULN = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;
interface IPool {
  function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
  function increaseObservationCardinalityNext(uint16) external;
}
contract TwapConsumer {
  IPool public pool;
  uint32 public window = 1800;
  function setWindow(uint32 w) external { window = w; }
  function price() external view returns (uint256) {
    uint32[] memory t = new uint32[](2);
    t[0] = window; t[1] = 0;
    (int56[] memory ticks,) = pool.observe(t);
    return uint256(uint56(ticks[0]));
  }
}
`;

const SAFE_OWNER = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;
interface IPool {
  function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory, uint160[] memory);
}
contract TwapConsumer {
  IPool public pool;
  uint32 public window = 1800;
  address public owner;
  function setWindow(uint32 w) external onlyOwner { window = w; }
  modifier onlyOwner() { require(msg.sender == owner); _; }
  function price() external view returns (uint256) {
    uint32[] memory t = new uint32[](2);
    t[0] = window; t[1] = 0;
    (int56[] memory ticks,) = pool.observe(t);
    return uint256(uint56(ticks[0]));
  }
}
`;

const NO_TWAP = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;
contract SpotOnly {
  function setWindow(uint32 w) external { }
  function price() external pure returns (uint256) { return 1; }
}
`;

describe("GG-ORACLE-TWAP-001", () => {
  it("flags unprivileged window setter with observe consumption", () => {
    const res = detectTwapObservationWindowManipulation(VULN);
    expect(res.ruleId).toBe(RULE_ID);
    expect(res.findings.length).toBeGreaterThan(0);
    expect(res.findings[0]!.severity).toBe("high");
    expect(res.findings[0]!.triggerPath).toMatch(/setWindow/);
    expect(res.findings[0]!.remediation).toMatch(/Gate window/i);
  });

  it("does not flag owner-gated window changes", () => {
    const res = detectTwapObservationWindowManipulation(SAFE_OWNER);
    expect(res.findings).toEqual([]);
  });

  it("does not flag contracts without TWAP reads", () => {
    const res = detectTwapObservationWindowManipulation(NO_TWAP);
    expect(res.findings).toEqual([]);
  });

  it("returns structured limitations for empty input", () => {
    const res = detectTwapObservationWindowManipulation("");
    expect(res.limitations.length).toBeGreaterThan(0);
    expect(res.findings).toEqual([]);
  });
});
