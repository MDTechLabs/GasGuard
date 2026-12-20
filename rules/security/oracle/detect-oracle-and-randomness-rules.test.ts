import { describe, expect, it } from "vitest";
import {
  detectIncompleteRoundFreshness,
  detectMixedFeedDecimals,
  detectPredictableRandomness,
  detectStaleFallback,
} from "./detect-oracle-and-randomness-rules";

const wrap = (body: string) => `pragma solidity ^0.8.0;\ncontract C {\n function f() external {\n ${body}\n }\n}`;

describe("oracle and randomness detectors", () => {
  it("reports block-derived winner selection (#1492)", () => {
    expect(detectPredictableRandomness(wrap("uint w = uint(blockhash(1)) % players.length; // winner")).detected).toBe(true);
  });

  it("reports freshness without round completeness (#1493)", () => {
    expect(detectIncompleteRoundFreshness(wrap("(uint r, int p,, uint t,) = feed.latestRoundData(); require(t > 0); use(p);")).detected).toBe(true);
  });

  it("reports unscaled mixed feeds (#1494)", () => {
    expect(detectMixedFeedDecimals(wrap("uint d = feed.decimals(); int p = feed.latestRoundData(); use(p, d);")).detected).toBe(true);
  });

  it("reports silent stale fallback (#1495)", () => {
    expect(detectStaleFallback(wrap("try feed.latestRoundData() returns (int p) { use(p); } catch { use(lastPrice); }")).detected).toBe(true);
  });
});
