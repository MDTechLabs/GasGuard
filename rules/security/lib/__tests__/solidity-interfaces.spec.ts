import { resolveInterfaceImplementations } from '../solidity-interfaces';

// Synthetic project: the interface lives in a dependency unit, the implementer in the project.
const IFACE = (pragma: string) => `pragma solidity ${pragma};
interface IToken {
  function transfer(address to, uint256 amount) external returns (bool);
  function balanceOf(address who) external view returns (uint256);
}`;
const IMPL = (pragma: string) => `pragma solidity ${pragma};
contract Token is IToken {
  function transfer(address to, uint256 amount) external returns (bool) { return true; }
  function balanceOf(address who) external view returns (uint256) { return 0; }
}`;

describe.each(['^0.8.20', '>=0.7.6 <0.8.0'])('interface implementations across units (pragma %s)', (pragma) => {
  const units = [
    { path: 'src/Token.sol', source: IMPL(pragma) },
    { path: 'lib/token/IToken.sol', source: IFACE(pragma) },
  ];

  it('resolves an implementer in another unit than its interface', () => {
    const { implementations } = resolveInterfaceImplementations(units);
    expect(implementations).toHaveLength(1);
    const impl = implementations[0];
    expect(impl.interface).toBe('IToken');
    expect(impl.interfaceUnit).toBe('lib/token/IToken.sol');
    expect(impl.implementer).toBe('Token');
    expect(impl.unit).toBe('src/Token.sol');
    expect(impl.complete).toBe(true);
    expect(impl.uncertain).toBe(false);
    expect(impl.implemented.map((i) => i.signature)).toEqual(['balanceOf(address)', 'transfer(address,uint256)']);
  });

  it('gives the same result whatever the unit order', () => {
    const a = resolveInterfaceImplementations(units);
    const b = resolveInterfaceImplementations([...units].reverse());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});

describe('interface implementations: negative and malformed cases', () => {
  const iface = { path: 'lib/IToken.sol', source: IFACE('^0.8.20') };

  it('lists the functions an implementer does not define', () => {
    const partial = {
      path: 'src/Partial.sol',
      source: 'pragma solidity ^0.8.20;\ncontract Partial is IToken { function balanceOf(address who) external view returns (uint256) { return 1; } }',
    };
    const [impl] = resolveInterfaceImplementations([iface, partial]).implementations;
    expect(impl.complete).toBe(false);
    expect(impl.missing).toEqual(['transfer(address,uint256)']);
  });

  it('marks an implementer with an unknown base as uncertain', () => {
    const unit = {
      path: 'src/Vault.sol',
      source: 'pragma solidity ^0.8.20;\ncontract Vault is IToken, Ownable { }',
    };
    const result = resolveInterfaceImplementations([iface, unit]);
    expect(result.implementations[0].uncertain).toBe(true);
    const diag = result.diagnostics.find((d) => d.code === 'unresolved-base')!;
    expect(diag.message).toMatch(/Ownable/);
    expect(diag.remediation).toMatch(/source unit/);
  });

  it('does not guess when an interface name is declared twice', () => {
    const copy = { path: 'vendor/IToken.sol', source: IFACE('^0.8.20') };
    const unit = { path: 'src/Token.sol', source: IMPL('^0.8.20') };
    const result = resolveInterfaceImplementations([iface, copy, unit]);
    expect(result.implementations).toEqual([]);
    expect(result.diagnostics.some((d) => d.code === 'ambiguous-contract-name')).toBe(true);
  });

  it('reports unusable units and keeps going with the rest', () => {
    const result = resolveInterfaceImplementations([
      iface,
      { path: 'src/Empty.sol', source: '' },
      { path: 'src/Token.sol', source: IMPL('^0.8.20') },
    ]);
    expect(result.implementations).toHaveLength(1);
    const diag = result.diagnostics.find((d) => d.code === 'empty-input')!;
    expect(diag.message).toMatch(/src\/Empty\.sol/);
  });

  it('returns a diagnostic for no input', () => {
    const result = resolveInterfaceImplementations(undefined);
    expect(result.implementations).toEqual([]);
    expect(result.diagnostics[0].code).toBe('empty-input');
    expect(result.diagnostics[0].remediation.length).toBeGreaterThan(0);
  });
});
