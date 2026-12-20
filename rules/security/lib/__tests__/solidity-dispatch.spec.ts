import { Diagnostic, maskCommentsAndStrings } from '../solidity-lite';
import { buildSourceModel } from '../solidity-inheritance';
import { resolveDispatch } from '../solidity-dispatch';

function source(src: string) {
  const diagnostics: Diagnostic[] = [];
  return buildSourceModel(maskCommentsAndStrings(src), src, diagnostics);
}

const SIGS = ['0.8.20', '0.7.6'];

describe.each(SIGS)('virtual and override dispatch (solc %s)', (version) => {
  const model = source(`pragma solidity ${version};
contract Base {
  function pay() public virtual returns (uint256) { return 1; }
  function fixed_() public returns (uint256) { return 3; }
  function run() external returns (uint256) { return pay(); }
}
contract Left is Base { function pay() public virtual override returns (uint256) { return 2; } }
contract Right is Base { function pay() public override returns (uint256) { return 4; } }
contract Solo { function only() public virtual returns (uint256) { return 5; } }
`);

  it('lists every possible body for a virtual function overridden in the source', () => {
    const r = resolveDispatch(model, 'Base', 'pay()');
    expect(r.certainty).toBe('possible');
    expect(r.targets.map((t) => t.contract)).toEqual(['Base', 'Left', 'Right']);
    expect(r.reasons).toEqual(['virtual-overridden-in-derived-contracts', 'override:Left', 'override:Right']);
  });

  it('is exact for a non-virtual function', () => {
    const r = resolveDispatch(model, 'Base', 'fixed_()');
    expect(r.certainty).toBe('exact');
    expect(r.targets.map((t) => t.contract)).toEqual(['Base']);
    expect(r.reasons).toEqual(['not-virtual']);
  });

  it('is exact for the most derived contract', () => {
    const r = resolveDispatch(model, 'Right', 'pay()');
    expect(r.certainty).toBe('exact');
    expect(r.targets[0].contract).toBe('Right');
  });

  it('says so when nothing overrides a virtual function but outside contracts could', () => {
    const r = resolveDispatch(model, 'Solo', 'only()');
    expect(r.certainty).toBe('exact');
    expect(r.reasons).toContain('derived-contracts-outside-source-not-visible');
  });

  it('is deterministic', () => {
    expect(JSON.stringify(resolveDispatch(model, 'Base', 'pay()'))).toBe(JSON.stringify(resolveDispatch(model, 'Base', 'pay()')));
  });
});

describe('dispatch uncertainty', () => {
  it('does not invent a target for a missing contract or function', () => {
    const model = source('contract A { function f() public {} }');
    expect(resolveDispatch(model, 'Nope', 'f()')).toMatchObject({ certainty: 'unknown', targets: [], reasons: ['contract-not-in-source'] });
    expect(resolveDispatch(model, 'A', 'g()')).toMatchObject({ certainty: 'unknown', targets: [], reasons: ['no-such-function'] });
  });

  it('reports a function that may live in a base outside the source', () => {
    const model = source('contract V is Ownable { function f() public {} }');
    const r = resolveDispatch(model, 'V', 'owner()');
    expect(r.certainty).toBe('unknown');
    expect(r.reasons).toEqual(['defined-only-in-unresolved-base', 'unresolved-base:Ownable']);
  });

  it('survives malformed input without throwing', () => {
    const model = source('contract A { function f() public virtual {');
    expect(() => resolveDispatch(model, 'A', 'f()')).not.toThrow();
  });
});
