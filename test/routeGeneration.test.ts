import assert from 'node:assert/strict';
import test from 'node:test';
import { generateOptimalPath, quoteFromHops, selectOptimalPath } from '../src/arbitrage/optimalPath';
import { generateRoutes, scorePool, selectScanWindow, PoolRef } from '../src/arbitrage/routeGeneration';
import { HopLeg } from '../src/types/ArbitrageTypes';

const USDC = '0x0000000000000000000000000000000000000001';
const WETH = '0x0000000000000000000000000000000000000002';
const GHST = '0x0000000000000000000000000000000000000003';
const MAI = '0x0000000000000000000000000000000000000004';
const majors = new Set([USDC, WETH]);

function pool(partial: PoolRef): PoolRef {
  return partial;
}

const pools: PoolRef[] = [
  pool({ id: 'qs-eth', dex: 'quickswap', tokens: [USDC, WETH], tvlUsd: 20_000_000, newness: 0 }),
  pool({ id: 'sushi-eth', dex: 'sushiswap', tokens: [USDC, WETH], tvlUsd: 15_000_000, newness: 0 }),
  pool({ id: 'qs-ghst', dex: 'quickswap', tokens: [USDC, GHST], tvlUsd: 8_000, newness: 0.6 }),
  pool({ id: 'sushi-ghst', dex: 'sushiswap', tokens: [USDC, GHST], tvlUsd: 5_000, newness: 0.7 }),
  pool({ id: 'curve-mai', dex: 'curve', tokens: [USDC, MAI], tvlUsd: 12_000, newness: 0.8 }),
  pool({ id: 'qs-mai', dex: 'quickswap', tokens: [USDC, MAI], tvlUsd: 9_000, newness: 0.5 })
];

test('long-tail and Curve pools outrank a deep major pool', () => {
  const major = scorePool(pools[0], majors);
  const tail = scorePool(pools[2], majors);
  const curve = scorePool(pools[4], majors);
  assert.ok(tail > major);
  assert.ok(curve > tail);
});

test('generated routes close, do not reuse a pool, and still include a major', () => {
  const routes = generateRoutes(pools, {
    majors,
    startTokens: [USDC],
    maxHops: 3,
    maxRoutes: 4,
    majorShare: 0.25
  });
  assert.ok(routes.length >= 2);
  assert.ok(routes.some((route) => route.majorOnly));
  assert.ok(routes.filter((route) => !route.majorOnly).length >= routes.filter((route) => route.majorOnly).length);
  assert.ok(routes.some((route) => route.touchesCurveOrBalancer));
  for (const route of routes) {
    assert.equal(route.tokens[0], route.tokens[route.tokens.length - 1]);
    assert.equal(new Set(route.hops.map((hop) => hop.poolId)).size, route.hops.length);
    assert.ok(route.hops.length >= 2);
  }
  const ordered = routes.filter((route) => !route.majorOnly).map((route) => route.longTailScore);
  const sorted = [...ordered].sort((a, b) => b - a);
  assert.deepEqual(ordered, sorted);
});

test('major cycles stay reachable when long-tail edges crowd the beam', () => {
  const crowded: PoolRef[] = [
    { id: 'qs-eth', dex: 'quickswap', tokens: [USDC, WETH], tvlUsd: 20_000_000, newness: 0 },
    { id: 'sushi-eth', dex: 'sushiswap', tokens: [USDC, WETH], tvlUsd: 15_000_000, newness: 0 }
  ];
  for (let i = 0; i < 12; i++) {
    const token = `0x${(i + 16).toString(16).padStart(40, '0')}`;
    crowded.push({ id: `qs-${i}`, dex: 'quickswap', tokens: [USDC, token], tvlUsd: 5_000, newness: 0.9 });
    crowded.push({ id: `sushi-${i}`, dex: 'sushiswap', tokens: [USDC, token], tvlUsd: 4_000, newness: 0.9 });
  }
  const routes = generateRoutes(crowded, {
    majors,
    startTokens: [USDC],
    maxHops: 2,
    maxRoutes: 10,
    majorShare: 0.2
  });
  assert.ok(routes.some((route) => route.majorOnly && route.hops.some((hop) => hop.poolId === 'qs-eth')));
});

test('a scan window keeps a major route while rotating the long tail', () => {
  const routes = generateRoutes(pools, {
    majors,
    startTokens: [USDC],
    maxHops: 2,
    maxRoutes: 8,
    majorShare: 0.25
  });
  const first = selectScanWindow(routes, 0, 4, 0.25);
  const later = selectScanWindow(routes, 2, 4, 0.25);
  assert.ok(first.some((route) => route.majorOnly));
  assert.ok(later.some((route) => route.majorOnly));
  assert.ok(first.filter((route) => !route.majorOnly).length >= first.filter((route) => route.majorOnly).length);
});

test('optimal path uses the quoted venues and the larger absolute profit', () => {
  const small: HopLeg[] = [
    { dex: 'quickswap', pool: 'qs-ghst', tokenIn: USDC, tokenOut: GHST, amountIn: 100n, amountOut: 90n },
    { dex: 'curve', pool: 'curve-mai', tokenIn: GHST, tokenOut: USDC, amountIn: 90n, amountOut: 110n }
  ];
  const large: HopLeg[] = [
    { dex: 'sushiswap', pool: 'sushi-ghst', tokenIn: USDC, tokenOut: GHST, amountIn: 1000n, amountOut: 800n },
    { dex: 'balancer', pool: 'bal', tokenIn: GHST, tokenOut: USDC, amountIn: 800n, amountOut: 1300n }
  ];
  const single = generateOptimalPath(quoteFromHops(small));
  assert.equal(single.dex1, 'quickswap');
  assert.equal(single.dex2, 'curve');
  assert.equal(single.profitable, true);
  assert.equal(single.estimatedProfit, 10n);
  assert.deepEqual(single.swapPath, [[USDC, GHST], [GHST, USDC]]);
  assert.notEqual(single.dex1, 'sushiswap');

  const best = selectOptimalPath([small, large]);
  assert.ok(best);
  assert.equal(best?.optimalLoanAmount, 1000n);
  assert.equal(best?.estimatedProfit, 300n);
  assert.equal(best?.dex2, 'balancer');
});

test('a quote with no hops is not assigned a fake venue', () => {
  const empty = generateOptimalPath({
    pair: 'USDC-WETH',
    baseToken: { symbol: 'USDC', address: USDC, decimals: 6 },
    quoteToken: { symbol: 'WETH', address: WETH, decimals: 18 },
    from: USDC,
    to: WETH,
    amountIn: 1n,
    quickswap: { forwardOut: 1n, reverseOut: 1n },
    sushiswap: { forwardOut: 1n, reverseOut: 1n },
    entropyFactor: 0.5,
    profitPercentage: 5
  });
  assert.equal(empty.profitable, false);
  assert.equal(empty.dex1, '');
  assert.equal(empty.dex2, '');
  assert.equal(empty.swapPath.length, 0);
});
