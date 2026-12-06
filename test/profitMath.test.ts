import assert from 'node:assert/strict';
import test from 'node:test';
import { computeProfit, flashLoanPremium, gasCostWei, minOutWithSlippage, usdToRaw } from '../src/arbitrage/profitMath';

test('Aave premium rounds up and is exact on a 1000 USDC notionals', () => {
  assert.equal(flashLoanPremium(1_000_000_000n, 5), 500_000n);
  assert.equal(flashLoanPremium(3n, 1), 1n);
  assert.equal(flashLoanPremium(10_000n, 0), 0n);
});

test('net profit subtracts the flash-loan premium and gas priced into the base token', () => {
  const gasUnits = 100_000n;
  const gasPriceWei = 100_000_000_000n;
  assert.equal(gasCostWei(gasUnits, gasPriceWei), 10_000_000_000_000_000n);

  const profit = computeProfit({
    amountIn: 1_000_000_000n,
    amountOut: 1_010_000_000n,
    premiumBps: 5,
    gasUnits,
    gasPriceWei,
    nativePriceUsd: 2,
    baseDecimals: 6,
    basePriceUsd: 1
  });

  assert.equal(profit.grossProfit, 10_000_000n);
  assert.equal(profit.flashLoanPremium, 500_000n);
  assert.equal(profit.gasCostUsd, 0.02);
  assert.equal(profit.gasCostInBase, usdToRaw(0.02, 1, 6));
  assert.equal(profit.netProfit, 10_000_000n - 500_000n - 20_000n);
  assert.ok(profit.netProfitUsd > 9.4 && profit.netProfitUsd < 9.5);
});

test('a round trip that only covers principal is a loss after premium and gas', () => {
  const profit = computeProfit({
    amountIn: 1_000_000n,
    amountOut: 1_000_000n,
    premiumBps: 5,
    gasUnits: 200_000n,
    gasPriceWei: 50n * 10n ** 9n,
    nativePriceUsd: 0.5,
    baseDecimals: 6,
    basePriceUsd: 1
  });
  assert.ok(profit.netProfit < 0n);
  assert.ok(profit.netProfitUsd < 0);
});

test('a positive quoted hop never gets a zero minimum', () => {
  assert.equal(minOutWithSlippage(1n, 100), 1n);
  assert.equal(minOutWithSlippage(0n, 100), 0n);
  assert.equal(minOutWithSlippage(10_000n, 100), 9_900n);
});
