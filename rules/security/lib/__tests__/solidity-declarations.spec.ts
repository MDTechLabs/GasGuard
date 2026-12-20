import { mapInheritedDeclarations } from '../solidity-declarations';

// Synthetic fixtures; the same shape is checked on two compiler lines.
const body = `
contract A {
  uint256 internal total;
  modifier gate() virtual { _; }
  function f() public virtual returns (uint256) { return 1; }
}
contract B is A {
  function f() public virtual override returns (uint256) { return 2; }
}
contract C is B {
  modifier gate() override { _; }
  function g() external returns (uint256) { return f(); }
}
`;

describe.each(['^0.8.20', '>=0.7.6 <0.8.0'])('inherited declaration origins (pragma %s)', (pragma) => {
  const src = `// SPDX-License-Identifier: MIT\npragma solidity ${pragma};\n${body}`;
  const map = mapInheritedDeclarations(src, 'fixtures/Chain.sol');
  const c = map.contracts.find((x) => x.contract === 'C')!;
  const decl = (name: string) => c.declarations.find((d) => d.name === name)!;

  it('points an inherited function at the base that declares it', () => {
    const f = decl('f');
    expect(f.inherited).toBe(true);
    expect(f.contract).toBe('B');
    expect(f.offset).toBe(src.indexOf('function f() public virtual override'));
    expect(src.slice(f.offset, f.offset + 8)).toBe('function');
    expect(f.overrides.map((o) => o.contract)).toEqual(['A']);
    expect(f.overrides[0].offset).toBe(src.indexOf('function f() public virtual returns'));
  });

  it('keeps own declarations and inherited state variables apart', () => {
    expect(decl('g').inherited).toBe(false);
    expect(decl('gate').inherited).toBe(false);
    expect(decl('gate').overrides.map((o) => o.contract)).toEqual(['A']);
    const total = decl('total');
    expect(total.kind).toBe('state-variable');
    expect(total.contract).toBe('A');
    expect(total.inherited).toBe(true);
  });

  it('reports 1-based line and column of the original text', () => {
    const f = decl('f');
    const before = src.slice(0, f.offset).split('\n');
    expect(f.line).toBe(before.length);
    expect(f.column).toBe(before[before.length - 1].length + 1);
  });

  it('is deterministic', () => {
    expect(JSON.stringify(mapInheritedDeclarations(src, 'fixtures/Chain.sol'))).toBe(JSON.stringify(map));
  });
});

describe('inherited declarations: unsupported and malformed input', () => {
  it('leaves bases from another file unresolved instead of guessing', () => {
    const map = mapInheritedDeclarations(
      'pragma solidity ^0.8.20;\ncontract V is Ownable { function f() external {} }',
    );
    expect(map.contracts[0].unresolvedBases).toEqual(['Ownable']);
    expect(map.contracts[0].declarations.map((d) => d.name)).toEqual(['f']);
    const diag = map.diagnostics.find((d) => d.code === 'unresolved-base')!;
    expect(diag.remediation).toMatch(/source unit/);
  });

  it('returns a structured diagnostic for an unsupported compiler line', () => {
    const map = mapInheritedDeclarations('pragma solidity ^0.4.24;\ncontract Old { function f() public {} }');
    const diag = map.diagnostics.find((d) => d.code === 'unsupported-compiler')!;
    expect(diag.level).toBe('warning');
    expect(diag.remediation).toMatch(/0\.6\.0/);
  });

  it.each([
    ['', 'empty-input'],
    ['pragma solidity ^0.8.20;', 'no-contract'],
    [42 as unknown as string, 'invalid-input'],
  ])('rejects %p with %s and a remediation', (input, code) => {
    const map = mapInheritedDeclarations(input);
    expect(map.contracts).toEqual([]);
    expect(map.diagnostics[0].code).toBe(code);
    expect(map.diagnostics[0].remediation.length).toBeGreaterThan(0);
  });

  it('warns about unbalanced braces but still returns what it found', () => {
    const map = mapInheritedDeclarations('pragma solidity ^0.8.20;\ncontract A { function f() public {');
    expect(map.diagnostics.some((d) => d.code === 'unbalanced-delimiters')).toBe(true);
  });
});
