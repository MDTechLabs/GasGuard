import { describe, expect, it } from "vitest";
import {
  detectBlockNumberEconomics,
  detectMissingSequencerUptime,
  detectPrevrandaoDecision,
  detectUnsafeOracleBounds,
} from "./detect-advanced-oracle-and-time-rules";

const wrap = (body: string) => `pragma solidity ^0.8.0;\ncontract C {\n function f() external {\n ${body}\n }\n}`;

describe("advanced oracle and time detectors", () => {
  it("reports block number in economic logic (#1490)", () => {
    expect(detectBlockNumberEconomics(wrap("reward = block.number * rate;")).detected).toBe(true);
  });

  it("reports prevrandao winner selection (#1491)", () => {
    expect(detectPrevrandaoDecision(wrap("winner = players[uint(block.prevrandao) % players.length];")).detected).toBe(true);
  });

  it("reports missing sequencer uptime on L2 feeds (#1496)", () => {
    expect(detectMissingSequencerUptime(wrap("int p = feed.latestRoundData(); // l2 sequencer feed")).detected).toBe(true);
  });

  it("reports unbounded oracle answers (#1497)", () => {
    expect(detectUnsafeOracleBounds(wrap("int p = latestRoundData(); use(p);")).detected).toBe(true);
  });
});
