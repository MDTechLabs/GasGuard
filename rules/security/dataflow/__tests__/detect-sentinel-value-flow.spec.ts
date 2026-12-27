import { SolidityAnalyzer } from '../../../../libs/engine/analyzers/solidity-analyzer';
import {
  RULE_ID,
  detectSentinelValueFlow,
} from '../detect-sentinel-value-flow';

describe('GG-DATAFLOW-SENTINEL-001 sentinel value flow detector', () => {
  it('flags a minimal vulnerable fixture with stable rule ID, source location, trace, and remediation', () => {
    const vulnerable = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
  function transfer(address to, uint256 amount) external returns (bool);
}

contract FeeCollector {
  address public treasury;
  IERC20 public token;

  function disableTreasury() external {
    treasury = address(0);
  }

  function sweep(uint256 amount) external {
    token.transfer(treasury, amount);
  }
}
`;

    const result = detectSentinelValueFlow([{ path: 'FeeCollector.sol', content: vulnerable }]);
    expect(result.analyzed).toBe(true);
    expect(result.ruleId).toBe(RULE_ID);
    expect(result.findings).toHaveLength(1);

    const finding = result.findings[0];
    expect(finding.ruleId).toBe('GG-DATAFLOW-SENTINEL-001');
    expect(finding.kind).toBe('sentinel-storage-unchecked-read');
    expect(finding.severity).toBe('high');
    expect(finding.confidence).toBe('high');
    expect(finding.file).toBe('FeeCollector.sol');
    expect(finding.line).toBe(17);
    expect(finding.contract).toBe('FeeCollector');
    expect(finding.function).toBe('sweep');
    expect(finding.confidenceEvidence.length).toBeGreaterThanOrEqual(2);
    expect(finding.remediation).toContain('address(0)');
    expect(result.limitations?.length).toBeGreaterThan(0);
  });

  it('produces zero findings for a semantically equivalent safe fixture guarded by require or branch', () => {
    const safe = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
  function transfer(address to, uint256 amount) external returns (bool);
}

contract SafeFeeCollector {
  address public treasury;
  IERC20 public token;

  function disableTreasury() external {
    treasury = address(0);
  }

  function sweepWithRequire(uint256 amount) external {
    require(treasury != address(0), "treasury unset");
    token.transfer(treasury, amount);
  }

  function sweepWithBranch(uint256 amount) external {
    if (treasury != address(0)) {
      token.transfer(treasury, amount);
    }
  }
}
`;

    const result = detectSentinelValueFlow(safe);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(0);
  });

  it('tracks boundary sentinel values (type(uint256).max and type(int256).min) across branch merges', () => {
    const boundaryMerged = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract RateModel {
  uint256 public constant SENTINEL_RATE = type(uint256).max;

  function applyRate(bool useOverride, uint256 amount) external pure returns (uint256) {
    uint256 rate = SENTINEL_RATE;
    if (useOverride) {
      rate = 100;
    }
    return amount + rate;
  }

  function signedNegate(bool init) external pure returns (int256) {
    int256 delta = type(int256).min;
    if (init) {
      delta = 5;
    }
    return delta * 2;
  }
}
`;

    const result = detectSentinelValueFlow(boundaryMerged);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(2);
    expect(result.findings.every((f) => f.kind === 'sentinel-branch-merge-leak')).toBe(true);
    expect(result.findings.every((f) => f.confidence === 'high')).toBe(true);
    expect(result.findings.map((f) => f.details?.sentinelKind)).toEqual(
      expect.arrayContaining(['max-uint', 'min-int']),
    );
  });

  it('recognizes inherited modifiers and library guards as safe boundaries', () => {
    const guardedByInheritanceAndLib = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library GuardLib {
  function requireNonZero(address target) internal pure {
    require(target != address(0), "zero");
  }
}

abstract contract BaseVault {
  address public payoutTarget;
  uint256 public divisor;

  modifier validDivisor() {
    require(divisor != 0, "zero divisor");
    _;
  }

  function resetAll() external {
    delete payoutTarget;
    divisor = 0;
  }
}

contract Vault is BaseVault {
  using GuardLib for address;

  function distribute(uint256 total) external validDivisor returns (uint256) {
    payoutTarget.requireNonZero();
    payable(payoutTarget).transfer(total / divisor);
    return total / divisor;
  }
}
`;

    const result = detectSentinelValueFlow(guardedByInheritanceAndLib);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(0);
  });

  it('downgrades confidence when an unresolved inherited base prevents a sound conclusion', () => {
    const withUnresolvedBase = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract ChildVault is ExternalBase {
  address public target;

  function clearTarget() external {
    target = address(0);
  }

  function forward(uint256 amount) external {
    payable(target).transfer(amount);
  }
}
`;

    const result = detectSentinelValueFlow(withUnresolvedBase);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].confidence).toBe('low');
    expect(result.limitations?.some((l) => l.includes('ExternalBase'))).toBe(true);
  });

  it('does not emit high-confidence findings for unresolved external call values', () => {
    const dynamicExternal = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IOracle {
  function getDivisor() external view returns (uint256);
}

contract DynamicConsumer {
  IOracle public oracle;

  function quote(uint256 x) external view returns (uint256) {
    uint256 d = oracle.getDivisor();
    return x / d;
  }
}
`;

    const result = detectSentinelValueFlow(dynamicExternal);
    expect(result.analyzed).toBe(true);
    expect(result.findings.filter((f) => f.confidence === 'high')).toHaveLength(0);
  });

  it('produces diagnostics instead of crashes on malformed input and budget exhaustion', () => {
    const malformed = detectSentinelValueFlow('not valid solidity {{{');
    expect(malformed.analyzed).toBe(false);
    expect(malformed.diagnostics.some((d) => d.level === 'error')).toBe(true);

    const manyStatements = `pragma solidity ^0.8.20;
contract Big {
  function run(uint256 x) external pure returns (uint256) {
    uint256 d = 0;
    uint256 a = 1;
    uint256 b = 2;
    uint256 c = 3;
    return x / d;
  }
}`;
    const limited = detectSentinelValueFlow(manyStatements, {
      limits: { maxStatementsPerFunction: 2 },
    });
    expect(limited.analyzed).toBe(true);
    expect(limited.diagnostics.some((d) => d.code === 'analysis-budget-exhausted')).toBe(true);
  });

  it('integrates with SolidityAnalyzer and emits normalized findings with rule metadata', async () => {
    const analyzer = new SolidityAnalyzer();
    await analyzer.initialize();

    const code = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract SplitPool {
  function split(bool active, uint256 total) external pure returns (uint256) {
    uint256 shares = 0;
    if (active) {
      shares = 4;
    }
    return total / shares;
  }
}
`;

    const analysis = await analyzer.analyze(code, 'SplitPool.sol');
    const sentinelFindings = analysis.findings.filter((f) => f.ruleId === RULE_ID);
    expect(sentinelFindings).toHaveLength(1);
    expect(sentinelFindings[0].location.file).toBe('SplitPool.sol');
    expect(sentinelFindings[0].location.startLine).toBe(10);
    expect(sentinelFindings[0].metadata?.confidence).toBe('high');
    expect(sentinelFindings[0].metadata?.limitations).toBeDefined();
    expect(sentinelFindings[0].suggestedFix?.description).toBeTruthy();
  });
});
