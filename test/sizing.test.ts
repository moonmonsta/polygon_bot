import assert from 'node:assert/strict';
import test from 'node:test';
import { gapClosed, reserveMoveUsd } from '../src/measure/backrun';
import { goldenSectionSearch, pickOptimalSize, routeDepthUsd, sizesWithinDepth } from '../src/measure/sizing';

test('size grid stays inside pool depth and the $50k cap', () => {
  assert.deepEqual(sizesWithinDepth(1_000), [20, 50, 150, 400, 1_000]);
  assert.equal(sizesWithinDepth(80_000).at(-1), 50_000);
  assert.deepEqual(sizesWithinDepth(3), []);
});

test('route depth is a fraction of the shallowest hop', () => {
  assert.equal(routeDepthUsd([10_000, 4_000, 80_000], 0.25), 1_000);
  assert.equal(routeDepthUsd([0, 0]), 0);
});

test('golden section finds the peak of a unimodal profit curve', () => {
  const best = goldenSectionSearch(1, 100, (size) => -((size - 37) ** 2) + 50, 12);
  assert.ok(Math.abs(best.size - 37) < 2, `size ${best.size}`);
  assert.ok(best.value > 45);
});

test('wallet funding is chosen only when the clip fits and it nets more', () => {
  const points = [
    { sizeUsd: 20, netFlashUsd: -1, netWalletUsd: 0.2, walletCovered: true },
    { sizeUsd: 5_000, netFlashUsd: 4, netWalletUsd: 6, walletCovered: true },
    { sizeUsd: 40_000, netFlashUsd: 9, netWalletUsd: 12, walletCovered: false }
  ];
  assert.equal(pickOptimalSize(points, 'flash')?.sizeUsd, 40_000);
  assert.equal(pickOptimalSize(points, 'wallet')?.sizeUsd, 5_000);
  // Flash at $40k nets more than any covered wallet clip, so "both" still uses the flash.
  assert.equal(pickOptimalSize(points, 'both')?.sizeUsd, 40_000);
  const coveredWins = [
    { sizeUsd: 5_000, netFlashUsd: 1, netWalletUsd: 8, walletCovered: true },
    { sizeUsd: 40_000, netFlashUsd: 3, netWalletUsd: 12, walletCovered: false }
  ];
  assert.equal(pickOptimalSize(coveredWins, 'both')?.sizeUsd, 5_000);
});

test('a reserve move is priced once and a collapsed gap counts as closed', () => {
  const before = '0xaaa=1000000;0xbbb=2000000000000000000';
  const after = '0xaaa=6000000;0xbbb=1000000000000000000';
  const usd = reserveMoveUsd(
    before,
    after,
    (token) => token === '0xaaa' ? 1 : 2000,
    (token) => token === '0xaaa' ? 6 : 18
  );
  assert.ok(usd > 1000);
  assert.equal(gapClosed(2, 0.1), true);
  assert.equal(gapClosed(2, 1.5), false);
  assert.equal(gapClosed(2, null), false);
});
