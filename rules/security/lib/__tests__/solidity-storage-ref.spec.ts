import {
  analyzeStorageReferences,
  joinStorageRefStates,
} from '../solidity-storage-ref';

describe('solidity-storage-ref semantic model', () => {
  it('joins storage reference states soundly across branches', () => {
    expect(joinStorageRefStates('initialized', 'initialized')).toBe('initialized');
    expect(joinStorageRefStates('uninitialized', 'initialized')).toBe('maybe-uninitialized');
    expect(joinStorageRefStates('maybe-uninitialized', 'initialized')).toBe('maybe-uninitialized');
    expect(joinStorageRefStates('dangling', 'initialized')).toBe('dangling');
    expect(joinStorageRefStates('assembly-bound', 'initialized')).toBe('assembly-bound');
    expect(joinStorageRefStates('unknown', 'uninitialized')).toBe('maybe-uninitialized');
  });

  it('tracks branch-conditional initialization and tuple destructuring assignments', () => {
    const src = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract Ledger {
  struct Entry { uint256 balance; }
  mapping(uint256 => Entry) public entries;

  function partialInit(bool cond, uint256 id) external {
    Entry storage ref;
    if (cond) {
      ref = entries[id];
    }
    ref.balance = 100;
  }

  function tupleAlias(uint256 id) external {
    Entry storage a;
    Entry storage b;
    (b, ) = (a, id);
    b.balance = 1;
  }
}
`;

    const report = analyzeStorageReferences(src);
    expect(report.analyzed).toBe(true);
    const partial = report.observations.filter((o) => o.function === 'partialInit');
    expect(partial).toHaveLength(1);
    expect(partial[0].fromBranchMerge).toBe(true);
    expect(partial[0].ref.state).toBe('maybe-uninitialized');
    expect(partial[0].useKind).toBe('member-write');

    const tupleObs = report.observations.filter((o) => o.function === 'tupleAlias');
    expect(tupleObs.length).toBeGreaterThanOrEqual(2);
    expect(tupleObs.some((o) => o.useKind === 'alias-rhs' && o.variable === 'a')).toBe(true);
    expect(tupleObs.some((o) => o.useKind === 'member-write' && o.variable === 'b')).toBe(true);
  });

  it('treats explicit ERC-7201 assembly slot bindings as assembly-bound rather than uninitialized', () => {
    const erc7201 = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract NamespacedVault {
  struct VaultStorage { uint256 total; }
  bytes32 private constant STORAGE_LOCATION = 0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef;

  function _getVaultStorage() private pure returns (VaultStorage storage $) {
    assembly {
      $.slot := STORAGE_LOCATION
    }
  }

  function deposit(uint256 amt) external {
    VaultStorage storage $ = _getVaultStorage();
    $.total += amt;
  }
}
`;

    const report = analyzeStorageReferences(erc7201);
    expect(report.analyzed).toBe(true);
    expect(report.observations).toHaveLength(0);
  });

  it('detects dangling storage references invalidated by pop() or delete', () => {
    const src = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract QueueStore {
  struct Slot { uint256 value; }
  Slot[] public slots;

  function corrupt() external {
    Slot storage last = slots[slots.length - 1];
    slots.pop();
    last.value = 999;
  }
}
`;

    const report = analyzeStorageReferences(src);
    expect(report.analyzed).toBe(true);
    expect(report.observations).toHaveLength(1);
    expect(report.observations[0].ref.state).toBe('dangling');
    expect(report.observations[0].ref.backingCollection).toBe('slots');
  });

  it('detects legacy pre-0.5.0 implicit storage struct pointers', () => {
    const legacy = `pragma solidity ^0.4.24;

contract LegacyVault {
  address public owner;
  struct Record { address user; }

  function overwrite(address attacker) external {
    Record r;
    r.user = attacker;
  }
}
`;

    const report = analyzeStorageReferences(legacy);
    expect(report.analyzed).toBe(true);
    expect(report.observations).toHaveLength(1);
    expect(report.observations[0].variable).toBe('r');
    expect(report.observations[0].ref.state).toBe('uninitialized');
  });

  it('emits diagnostics on malformed input and budget exhaustion without throwing', () => {
    const malformed = analyzeStorageReferences(undefined as unknown as string);
    expect(malformed.analyzed).toBe(false);
    expect(malformed.diagnostics.some((d) => d.code === 'invalid-input')).toBe(true);

    const deep = `pragma solidity ^0.8.20;
contract Deep {
  struct S { uint256 v; }
  S public s0;
  function f(bool a, bool b, bool c) external {
    S storage r;
    if (a) { if (b) { if (c) { r = s0; } } }
    r.v = 1;
  }
}`;
    const capped = analyzeStorageReferences(deep, { maxBranchDepth: 1 });
    expect(capped.analyzed).toBe(true);
    expect(capped.budgetExhausted).toBe(true);
    expect(capped.diagnostics.some((d) => d.code === 'analysis-budget-exhausted')).toBe(true);
  });
});
