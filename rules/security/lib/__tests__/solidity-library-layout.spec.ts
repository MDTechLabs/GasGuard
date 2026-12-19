import { interpretLibraryStorage, valueTypeSize } from '../solidity-library-layout';

// Synthetic fixture, checked on two compiler lines.
const LIB = (pragma: string) => `pragma solidity ${pragma};
library Vote {
  bytes32 internal constant SLOT = keccak256("example.vote.storage");
  struct Ballot {
    uint128 yes;
    uint128 no;
    address owner;
    mapping(address => bool) seen;
    bool closed;
  }
  function tally(Ballot storage b) internal view returns (uint256) { return b.yes + b.no; }
  function at() internal pure returns (bytes32 s) { s = SLOT; }
}
`;

describe.each(['^0.8.20', '>=0.7.6 <0.8.0'])('library storage layout (pragma %s)', (pragma) => {
  const result = interpretLibraryStorage(LIB(pragma));
  const lib = result.libraries[0];

  it('packs value types and gives a mapping its own slot', () => {
    const ballot = lib.structs[0];
    expect(ballot.complete).toBe(true);
    expect(ballot.fields.map((f) => [f.name, f.slot, f.offset, f.size])).toEqual([
      ['yes', 0, 0, 16],
      ['no', 0, 16, 16],
      ['owner', 1, 0, 20],
      ['seen', 2, 0, 32],
      ['closed', 3, 0, 1],
    ]);
    expect(ballot.slots).toBe(4);
  });

  it('reports storage pointers and slot constants', () => {
    expect(lib.accessors).toEqual([
      { function: 'tally', param: 'b', type: 'Ballot', line: expect.any(Number), assemblySlot: false },
    ]);
    expect(lib.slotConstants.map((c) => [c.name, c.expression])).toEqual([['SLOT', 'keccak256("example.vote.storage")']]);
  });

  it('is deterministic', () => {
    expect(JSON.stringify(interpretLibraryStorage(LIB(pragma)))).toBe(JSON.stringify(result));
  });
});

describe('library storage layout: edge cases', () => {
  it('returns nothing for a library that touches no storage', () => {
    const r = interpretLibraryStorage('pragma solidity ^0.8.20;\nlibrary M { function add(uint a, uint b) internal pure returns (uint) { return a + b; } }');
    expect(r.libraries[0]).toMatchObject({ library: 'M', structs: [], accessors: [], slotConstants: [] });
  });

  it('stops at a field type it cannot interpret and says so', () => {
    const r = interpretLibraryStorage(
      'pragma solidity ^0.8.20;\nlibrary L { struct S { uint8 a; Other.Item item; uint8 b; } }',
    );
    const s = r.libraries[0].structs[0];
    expect(s.complete).toBe(false);
    expect(s.slots).toBeNull();
    expect(s.fields.map((f) => f.slot)).toEqual([0, null, null]);
    const diag = r.diagnostics.find((d) => d.code === 'unsupported-field-type')!;
    expect(diag.message).toMatch(/Other\.Item/);
    expect(diag.remediation.length).toBeGreaterThan(0);
  });

  it('flags assembly that assigns a slot instead of guessing it', () => {
    const r = interpretLibraryStorage(
      'pragma solidity ^0.8.20;\nlibrary L { struct S { uint256 a; } function get(bytes32 p) internal pure returns (S storage s) { assembly { s.slot := p } } }',
    );
    expect(r.diagnostics.some((d) => d.code === 'assembly-slot-assignment')).toBe(true);
  });

  it('flags a non-constant state variable in a library', () => {
    const r = interpretLibraryStorage('pragma solidity ^0.8.20;\nlibrary L { uint256 x; }');
    expect(r.diagnostics.some((d) => d.code === 'library-state-variable')).toBe(true);
  });

  it('returns a structured diagnostic for an unsupported compiler line and for bad input', () => {
    const old = interpretLibraryStorage('pragma solidity ^0.4.24;\nlibrary L { struct S { uint a; } }');
    expect(old.diagnostics.some((d) => d.code === 'unsupported-compiler')).toBe(true);
    const empty = interpretLibraryStorage('');
    expect(empty.libraries).toEqual([]);
    expect(empty.diagnostics[0]).toMatchObject({ code: 'empty-input' });
    expect(empty.diagnostics[0].remediation.length).toBeGreaterThan(0);
  });

  it('sizes value types', () => {
    expect([valueTypeSize('uint'), valueTypeSize('int8'), valueTypeSize('bytes4'), valueTypeSize('address payable')]).toEqual([32, 1, 4, 20]);
    expect([valueTypeSize('uint7'), valueTypeSize('bytes33'), valueTypeSize('Thing')]).toEqual([null, null, null]);
  });
});
