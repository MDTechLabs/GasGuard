import { SolidityAnalyzer } from '../../../../libs/engine/analyzers/solidity-analyzer';
import {
  RULE_ID,
  detectUninitializedStorageRef,
} from '../detect-uninitialized-storage-ref';

describe('GG-DATAFLOW-STORAGE-REF-001 uninitialized storage reference detector', () => {
  it('flags a minimal vulnerable fixture with stable rule ID, source location, trace, and remediation', () => {
    const vulnerable = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract Vault {
  struct Position { uint256 shares; }
  mapping(address => Position) public positions;

  function update(bool flag, address user, uint256 amount) external {
    Position storage pos;
    if (flag) {
      pos = positions[user];
    }
    pos.shares = amount;
  }
}
`;

    const result = detectUninitializedStorageRef([{ path: 'Vault.sol', content: vulnerable }]);
    expect(result.analyzed).toBe(true);
    expect(result.ruleId).toBe(RULE_ID);
    expect(result.findings).toHaveLength(1);

    const f = result.findings[0];
    expect(f.ruleId).toBe('GG-DATAFLOW-STORAGE-REF-001');
    expect(f.kind).toBe('branch-uninitialized-storage-ref');
    expect(f.severity).toBe('critical');
    expect(f.confidence).toBe('high');
    expect(f.file).toBe('Vault.sol');
    expect(f.line).toBe(13);
    expect(f.contract).toBe('Vault');
    expect(f.function).toBe('update');
    expect(f.confidenceEvidence.length).toBeGreaterThanOrEqual(2);
    expect(f.remediation).toContain('pos');
    expect(result.limitations?.length).toBeGreaterThan(0);
  });

  it('produces zero findings for semantically equivalent safe fixtures (all branches initialized, early revert, memory, library getter)', () => {
    const safe = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library LayoutLib {
  struct State { uint256 count; }
  function get() internal pure returns (State storage s) {
    assembly {
      s.slot := 0x1234
    }
  }
}

contract SafeVault {
  struct Position { uint256 shares; }
  mapping(address => Position) public positions;
  Position public fallbackPos;

  function allBranchesInit(bool flag, address user, uint256 amount) external {
    Position storage pos;
    if (flag) {
      pos = positions[user];
    } else {
      pos = fallbackPos;
    }
    pos.shares = amount;
  }

  function earlyRevert(bool flag, address user, uint256 amount) external {
    Position storage pos;
    if (!flag) {
      revert();
    }
    pos = positions[user];
    pos.shares = amount;
  }

  function memoryStruct(uint256 amount) external pure returns (uint256) {
    Position memory pos;
    pos.shares = amount;
    return pos.shares;
  }

  function viaLibrary() external {
    LayoutLib.State storage st = LayoutLib.get();
    st.count += 1;
  }
}
`;

    const result = detectUninitializedStorageRef(safe);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(0);
  });

  it('detects uninitialized storage return parameters and inherited storage reference paths', () => {
    const inherited = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

abstract contract BaseStore {
  struct Order { uint256 qty; }
  mapping(uint256 => Order) internal orders;
}

contract OrderBook is BaseStore {
  function getOrderRef(bool exists, uint256 id) internal view returns (Order storage ref) {
    if (exists) {
      ref = orders[id];
    }
  }
}
`;

    const result = detectUninitializedStorageRef(inherited);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].kind).toBe('uninitialized-storage-return');
    expect(result.findings[0].confidence).toBe('high');
  });

  it('detects dangling storage references after array pop() or delete', () => {
    const dangling = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract ArrayStore {
  struct Node { uint256 id; }
  Node[] public nodes;

  function removeAndMutate() external {
    Node storage n = nodes[nodes.length - 1];
    delete nodes;
    n.id = 42;
  }
}
`;

    const result = detectUninitializedStorageRef(dangling);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].kind).toBe('dangling-storage-ref-write');
    expect(result.findings[0].severity).toBe('high');
    expect(result.findings[0].confidence).toBe('high');
  });

  it('downgrades confidence to low when an unresolved inherited base is present', () => {
    const unresolved = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract Derived is MissingBase {
  struct Item { uint256 v; }

  function write(bool flag) external {
    Item storage it;
    if (flag) {
      it = baseItem;
    }
    it.v = 7;
  }
}
`;

    const result = detectUninitializedStorageRef(unresolved);
    expect(result.analyzed).toBe(true);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].confidence).toBe('low');
    expect(result.limitations?.some((l) => l.includes('MissingBase'))).toBe(true);
  });

  it('handles malformed input and statement budget exhaustion with explicit diagnostics', () => {
    const emptyList = detectUninitializedStorageRef([]);
    expect(emptyList.analyzed).toBe(false);
    expect(emptyList.diagnostics.some((d) => d.code === 'empty-input')).toBe(true);

    const blankSource = detectUninitializedStorageRef('   ');
    expect(blankSource.analyzed).toBe(false);
    expect(blankSource.diagnostics.some((d) => d.level === 'error')).toBe(true);

    const largeFn = `pragma solidity ^0.8.20;
contract Many {
  struct S { uint256 x; }
  function f() external {
    S storage r;
    uint256 a = 1;
    uint256 b = 2;
    uint256 c = 3;
    r.x = a + b + c;
  }
}`;
    const limited = detectUninitializedStorageRef(largeFn, {
      limits: { maxStatementsPerFunction: 2 },
    });
    expect(limited.analyzed).toBe(true);
    expect(limited.diagnostics.some((d) => d.code === 'analysis-budget-exhausted')).toBe(true);
  });

  it('integrates with SolidityAnalyzer and emits normalized findings', async () => {
    const analyzer = new SolidityAnalyzer();
    await analyzer.initialize();

    const code = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract ComplexTuple {
  struct Bucket { uint256 total; }
  mapping(uint256 => Bucket) public buckets;

  function assignComplex(uint256 id) external {
    Bucket storage src;
    Bucket storage dst;
    (dst, ) = (src, id);
    dst.total = 10;
  }
}
`;

    const analysis = await analyzer.analyze(code, 'ComplexTuple.sol');
    const storageFindings = analysis.findings.filter((f) => f.ruleId === RULE_ID);
    expect(storageFindings.length).toBeGreaterThanOrEqual(1);
    expect(storageFindings[0].location.file).toBe('ComplexTuple.sol');
    expect(storageFindings[0].metadata?.confidence).toBe('high');
    expect(storageFindings[0].metadata?.limitations).toBeDefined();
    expect(storageFindings[0].suggestedFix?.description).toBeTruthy();
  });
});
