import { detectMultiHopFeeOnTransfer } from '../detect-multihop-fee-on-transfer';

const contract = (body: string, opts: { extra?: string; params?: string; header?: string; bases?: string } = {}) => `pragma solidity ^0.8.20;
${opts.header ?? ''}
contract Zapper${opts.bases ? ` is ${opts.bases}` : ''} {
${opts.extra ?? ''}
  IRouter public router;
  IERC20 public tokenIn;
  IERC20 public tokenOut;
  uint256 public totalOut;
  mapping(address => uint256) public credits;
  function zap(uint256 amountIn, uint256 minOut${opts.params ?? ''}) external {
${body}
  }
}`;
const kinds = (src: string) => detectMultiHopFeeOnTransfer(src).findings.map((f) => `${f.kind}:${f.severity}`);

const PATH3 = `    address[] memory path = new address[](3);
    path[0] = address(tokenIn); path[1] = weth; path[2] = address(tokenOut);`;
const SWAP3 = `${PATH3}
    uint256[] memory amounts = router.swapExactTokensForTokens(amountIn, minOut, path, address(this), block.timestamp);`;

describe('detectMultiHopFeeOnTransfer (#1501)', () => {
  describe('vulnerable fixtures', () => {
    it('flags a per-account credit of the router-reported last amount', () => {
      const r = detectMultiHopFeeOnTransfer(contract(`${SWAP3}\n    credits[msg.sender] += amounts[amounts.length - 1];`));
      expect(r.analyzed).toBe(true);
      expect(r.findings).toHaveLength(1);
      expect(r.findings[0]).toMatchObject({
        ruleId: 'GG-TOKEN-FEE-002', kind: 'credited-router-output', severity: 'high', confidence: 'medium', contract: 'Zapper', function: 'zap',
      });
      expect(r.findings[0].details).toMatchObject({ method: 'swapExactTokensForTokens', path: 'path', route: 'multi-hop' });
      expect(r.findings[0].confidenceEvidence.join(' ')).toMatch(/router swap: router\.swapExactTokensForTokens/);
      expect(r.findings[0].remediation).toMatch(/SupportingFeeOnTransferTokens/);
      expect(r.routerCalls[0]).toMatchObject({ route: 'multi-hop', status: 'flagged' });
    });

    it('rates an aggregate counter and a forward medium', () => {
      expect(kinds(contract(`${SWAP3}\n    totalOut += amounts[2];`))).toEqual(['credited-router-output:medium']);
      expect(kinds(contract(`${SWAP3}\n    tokenOut.safeTransfer(msg.sender, amounts[2]);`))).toEqual(['credited-router-output:medium']);
    });

    it('follows the reported amount through a local alias', () => {
      expect(kinds(contract(`${SWAP3}\n    uint256 out = amounts[2];\n    _mint(msg.sender, out);`))).toEqual(['credited-router-output:high']);
    });

    it('flags crediting a getAmountsOut quote for a caller-supplied path', () => {
      const r = detectMultiHopFeeOnTransfer(contract(
        `    uint256[] memory q = router.getAmountsOut(amountIn, route);\n    credits[msg.sender] += q[q.length - 1];`,
        { params: ', address[] calldata route' },
      ));
      expect(r.findings.map((f) => [f.kind, f.confidence])).toEqual([['credited-router-output', 'low']]);
      expect(r.findings[0].details).toMatchObject({ quote: true, route: 'caller-supplied' });
    });

    it('flags a strict multi-hop swap whose output is unused (revert / DoS)', () => {
      const r = detectMultiHopFeeOnTransfer(contract(`    router.swapExactTokensForTokens(amountIn, minOut, route, msg.sender, block.timestamp);`, { params: ', address[] calldata route' }));
      expect(r.findings.map((f) => `${f.kind}:${f.severity}`)).toEqual(['strict-router-multihop:low']);
      expect(r.findings[0].severityRationale).toMatch(/denial of service/);
    });

    it('flags a hop loop that chains computed outputs into the next transfer', () => {
      const body = `    uint256 amount = amountIn;
    for (uint256 i; i < pairs.length; i++) {
      amount = getAmountOut(amount, pairs[i]);
      IERC20(hopTokens[i + 1]).transfer(pairs[i + 1], amount);
    }`;
      const r = detectMultiHopFeeOnTransfer(contract(body, { extra: '  address[] public pairs;\n  address[] public hopTokens;' }));
      expect(r.findings.map((f) => `${f.kind}:${f.severity}`)).toEqual(['chained-hop-amount:medium']);
      expect(r.findings[0].details).toEqual({ outputs: ['amount'] });
    });
  });

  describe('safe fixtures', () => {
    it('accepts the SupportingFeeOnTransferTokens variant with balance deltas', () => {
      const body = `${PATH3}
    uint256 before = tokenOut.balanceOf(address(this));
    router.swapExactTokensForTokensSupportingFeeOnTransferTokens(amountIn, minOut, path, address(this), block.timestamp);
    uint256 received = tokenOut.balanceOf(address(this)) - before;
    credits[msg.sender] += received;`;
      const r = detectMultiHopFeeOnTransfer(contract(body));
      expect(r.findings).toEqual([]);
      expect(r.routerCalls[0].status).toBe('supporting-variant');
    });

    it('accepts a strict swap whose output is measured with balanceOf', () => {
      const body = `    uint256 before = tokenOut.balanceOf(address(this));
${SWAP3}
    credits[msg.sender] += tokenOut.balanceOf(address(this)) - before;`;
      const r = detectMultiHopFeeOnTransfer(contract(body));
      expect(r.findings).toEqual([]);
      expect(r.routerCalls[0].status).toBe('measured');
    });

    it('leaves fixed two-token routes to the single-hop rule', () => {
      const body = `    address[] memory path = new address[](2);
    path[0] = address(tokenIn); path[1] = address(tokenOut);
    uint256[] memory amounts = router.swapExactTokensForTokens(amountIn, minOut, path, address(this), block.timestamp);
    credits[msg.sender] += amounts[1];`;
      const r = detectMultiHopFeeOnTransfer(contract(body));
      expect(r.findings).toEqual([]);
      expect(r.routerCalls[0].status).toBe('single-hop');
    });

    it('accepts contracts that explicitly exclude fee-on-transfer tokens', () => {
      const r = detectMultiHopFeeOnTransfer(contract(`${SWAP3}\n    credits[msg.sender] += amounts[2];`, { header: '/// @custom:no-fee-on-transfer' }));
      expect(r.findings).toEqual([]);
      expect(r.routerCalls[0].status).toBe('excluded');
    });

    it('accepts a hop loop that measures each hop', () => {
      const body = `    uint256 amount = amountIn;
    for (uint256 i; i < pairs.length; i++) {
      uint256 b = IERC20(hopTokens[i + 1]).balanceOf(pairs[i + 1]);
      amount = getAmountOut(amount, pairs[i]);
      IERC20(hopTokens[i + 1]).transfer(pairs[i + 1], amount);
    }`;
      expect(kinds(contract(body, { extra: '  address[] public pairs;\n  address[] public hopTokens;' }))).toEqual([]);
    });
  });

  describe('boundaries', () => {
    it('reports a function inherited from an in-source base once, at the base', () => {
      const src = `pragma solidity ^0.8.20;
contract BaseZap {
  IRouter public router;
  uint256 public totalOut;
  function zap(uint256 amountIn, uint256 minOut, address[] calldata route) external {
    uint256[] memory amounts = router.swapExactTokensForTokens(amountIn, minOut, route, address(this), block.timestamp);
    totalOut += amounts[amounts.length - 1];
  }
}
contract Zapper is BaseZap {}`;
      const r = detectMultiHopFeeOnTransfer(src);
      expect(r.findings).toHaveLength(1);
      expect(r.findings[0]).toMatchObject({ contract: 'BaseZap', kind: 'credited-router-output' });
    });

    it('surfaces unresolved bases, helper swaps and library calls as limitations', () => {
      const r = detectMultiHopFeeOnTransfer(contract(
        `    uint256 out = _swapAlongPath(amountIn, minOut);\n    uint256 q = SwapLib.swapExact(router, amountIn);\n    credits[msg.sender] += out + q;`,
        { bases: 'ExternalRouterBase' },
      ));
      expect(r.findings).toEqual([]);
      expect(r.limitations.join('\n')).toMatch(/ExternalRouterBase/);
      expect(r.limitations.join('\n')).toMatch(/_swapAlongPath/);
      expect(r.limitations.join('\n')).toMatch(/SwapLib\.swapExact/);
    });

    it('produces deterministic results', () => {
      const src = contract(`${SWAP3}\n    credits[msg.sender] += amounts[2];`);
      expect(detectMultiHopFeeOnTransfer(src)).toEqual(detectMultiHopFeeOnTransfer(src));
    });

    it('fails safely on malformed or unsupported input', () => {
      for (const bad of [undefined, 3, '', 'hello']) {
        const r = detectMultiHopFeeOnTransfer(bad);
        expect(r.analyzed).toBe(false);
        expect(r.findings).toEqual([]);
        expect(r.diagnostics.length).toBeGreaterThan(0);
      }
      expect(() => detectMultiHopFeeOnTransfer('contract A { function f() external { router.swapExactTokensForTokens(')).not.toThrow();
    });
  });
});
