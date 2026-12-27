import {
  analyzeSentinelFlows,
  classifySentinelLiteral,
  joinSentinelStates,
} from '../solidity-sentinel-flow';

describe('solidity-sentinel-flow semantic model', () => {
  it('classifies standard boundary sentinel literals and named constants', () => {
    const consts = new Map([['UNSET_FEE', 'max-uint' as const]]);
    expect(classifySentinelLiteral('address(0)', consts)).toBe('zero-address');
    expect(classifySentinelLiteral('0', consts)).toBe('zero-number');
    expect(classifySentinelLiteral('bytes32(0)', consts)).toBe('zero-bytes32');
    expect(classifySentinelLiteral('type(uint256).max', consts)).toBe('max-uint');
    expect(classifySentinelLiteral('type(int256).min', consts)).toBe('min-int');
    expect(classifySentinelLiteral('UNSET_FEE', consts)).toBe('max-uint');
    expect(classifySentinelLiteral('SENTINEL_ADDRESS', consts)).toBe('named-sentinel');
    expect(classifySentinelLiteral('42', consts)).toBeNull();
  });

  it('joins lattice states soundly across control-flow merges', () => {
    expect(joinSentinelStates('definite-sentinel', 'definite-sentinel')).toBe('definite-sentinel');
    expect(joinSentinelStates('non-sentinel', 'non-sentinel')).toBe('non-sentinel');
    expect(joinSentinelStates('definite-sentinel', 'non-sentinel')).toBe('maybe-sentinel');
    expect(joinSentinelStates('uninitialized', 'non-sentinel')).toBe('maybe-sentinel');
    expect(joinSentinelStates('unknown', 'non-sentinel')).toBe('unknown');
    expect(joinSentinelStates('definite-sentinel', 'unknown')).toBe('maybe-sentinel');
  });

  it('tracks storage sentinel writes across functions and inherited bases', () => {
    const src = `
      // SPDX-License-Identifier: MIT
      pragma solidity ^0.8.20;

      contract BaseTreasury {
        address public recipient;

        function clearRecipient() external {
          delete recipient;
        }
      }

      contract PayoutVault is BaseTreasury {
        function payout(uint256 amount) external {
          payable(recipient).transfer(amount);
        }
      }
    `;

    const report = analyzeSentinelFlows(src);
    expect(report.analyzed).toBe(true);
    expect(report.storageSummaries['PayoutVault.recipient']?.state).toBe('definite-sentinel');
    expect(report.observations).toHaveLength(1);
    expect(report.observations[0]).toMatchObject({
      contract: 'PayoutVault',
      function: 'payout',
      variable: 'recipient',
      sinkKind: 'address-call',
    });
    expect(report.observations[0].value.origin).toBe('inherited-storage');
    expect(report.observations[0].value.trace.length).toBeGreaterThanOrEqual(2);
  });

  it('refines branch paths so guarded sinks produce no observation while unguarded merges do', () => {
    const src = `
      // SPDX-License-Identifier: MIT
      pragma solidity ^0.8.20;

      contract BranchSentinel {
        function safeBranch(bool flag, uint256 x) external pure returns (uint256) {
          uint256 denom = 0;
          if (flag) {
            denom = 10;
          }
          if (denom == 0) revert();
          return x / denom;
        }

        function leakyBranch(bool flag, uint256 x) external pure returns (uint256) {
          uint256 denom;
          if (flag) {
            denom = 10;
          } else {
            denom = 0;
          }
          return x / denom;
        }
      }
    `;

    const report = analyzeSentinelFlows(src);
    expect(report.analyzed).toBe(true);
    expect(report.observations.filter((o) => o.function === 'safeBranch')).toHaveLength(0);
    const leaky = report.observations.filter((o) => o.function === 'leakyBranch');
    expect(leaky).toHaveLength(1);
    expect(leaky[0].fromBranchMerge).toBe(true);
    expect(leaky[0].value.state).toBe('maybe-sentinel');
    expect(leaky[0].sinkKind).toBe('division-modulo');
  });

  it('marks inline assembly interactions as unknown dynamic boundaries', () => {
    const src = `
      // SPDX-License-Identifier: MIT
      pragma solidity ^0.8.20;

      contract AssemblyBoundary {
        function compute(uint256 x) external view returns (uint256) {
          uint256 d = 0;
          assembly {
            d := sload(0)
          }
          return x / d;
        }
      }
    `;

    const report = analyzeSentinelFlows(src);
    expect(report.analyzed).toBe(true);
    // Value became `unknown` in assembly, so no definite/maybe sentinel sink observation is produced.
    expect(report.observations).toHaveLength(0);
  });

  it('emits diagnostics and limitations on malformed input and resource-limit exhaustion', () => {
    const invalid = analyzeSentinelFlows(null as unknown as string);
    expect(invalid.analyzed).toBe(false);
    expect(invalid.diagnostics.some((d) => d.code === 'invalid-input')).toBe(true);

    const deepBranches = `
      pragma solidity ^0.8.20;
      contract Deep {
        function f(bool a, bool b, bool c, uint256 x) external pure returns (uint256) {
          uint256 d = 0;
          if (a) { if (b) { if (c) { d = 1; } } }
          return x / d;
        }
      }
    `;
    const capped = analyzeSentinelFlows(deepBranches, { maxBranchDepth: 1 });
    expect(capped.analyzed).toBe(true);
    expect(capped.budgetExhausted).toBe(true);
    expect(capped.diagnostics.some((d) => d.code === 'analysis-budget-exhausted')).toBe(true);
    expect(capped.limitations.some((l) => /resource budget/i.test(l))).toBe(true);
  });
});
