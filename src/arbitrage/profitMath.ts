/**
 * Pure flash-loan profit math. Amounts are raw token units.
 * Premium is rounded up so the cost is never understated.
 */

export interface ProfitInput {
  amountIn: bigint;
  amountOut: bigint;
  premiumBps: number;
  gasUnits: bigint;
  gasPriceWei: bigint;
  nativePriceUsd: number;
  baseDecimals: number;
  basePriceUsd: number;
}

export interface ProfitBreakdown {
  grossProfit: bigint;
  flashLoanPremium: bigint;
  gasCostWei: bigint;
  gasCostUsd: number;
  gasCostInBase: bigint;
  netProfit: bigint;
  grossProfitUsd: number;
  netProfitUsd: number;
  premiumUsd: number;
}

export function flashLoanPremium(amountIn: bigint, premiumBps: number): bigint {
  if (!Number.isInteger(premiumBps) || premiumBps < 0) {
    throw new Error('premiumBps must be a non-negative integer');
  }
  if (amountIn < 0n) {
    throw new Error('amountIn must be non-negative');
  }
  return (amountIn * BigInt(premiumBps) + 9999n) / 10000n;
}

export function gasCostWei(gasUnits: bigint, gasPriceWei: bigint): bigint {
  if (gasUnits < 0n || gasPriceWei < 0n) {
    throw new Error('gas units and gas price must be non-negative');
  }
  return gasUnits * gasPriceWei;
}

export function rawToUsd(amount: bigint, decimals: number, priceUsd: number): number {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error('decimals out of range');
  }
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const usd = (Number(abs) / 10 ** decimals) * priceUsd;
  return negative ? -usd : usd;
}

export function usdToRaw(usd: number, priceUsd: number, decimals: number): bigint {
  if (!(priceUsd > 0) || !Number.isFinite(usd) || !Number.isInteger(decimals) || decimals < 0) {
    return 0n;
  }
  const negative = usd < 0;
  const units = (Math.abs(usd) / priceUsd) * 10 ** decimals;
  if (!Number.isFinite(units)) return 0n;
  const raw = BigInt(Math.round(units));
  return negative ? -raw : raw;
}

export function profitPercent(amountIn: bigint, amountOut: bigint): number {
  if (amountIn <= 0n) return 0;
  const bps = ((amountOut - amountIn) * 10000n) / amountIn;
  return Number(bps) / 100;
}

/** Slippage floor for a quoted hop. A positive quote never encodes as zero. */
export function minOutWithSlippage(amountOut: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10000) {
    throw new Error('slippageBps must be an integer in [0, 10000)');
  }
  if (amountOut <= 0n) return 0n;
  const min = (amountOut * BigInt(10000 - slippageBps)) / 10000n;
  return min === 0n ? 1n : min;
}

export function estimateRouteGas(dexes: string[]): bigint {
  let gas = 280_000n;
  for (const dex of dexes) {
    if (dex === 'uniswap_v3') gas += 180_000n;
    else if (dex === 'curve') gas += 220_000n;
    else if (dex === 'balancer') gas += 200_000n;
    else gas += 120_000n;
  }
  return gas;
}

export function computeProfit(input: ProfitInput): ProfitBreakdown {
  if (!(input.nativePriceUsd > 0) || !(input.basePriceUsd > 0)) {
    throw new Error('token prices must be positive to compute net profit');
  }
  const grossProfit = input.amountOut - input.amountIn;
  const premium = flashLoanPremium(input.amountIn, input.premiumBps);
  const gasWei = gasCostWei(input.gasUnits, input.gasPriceWei);
  const gasCostUsd = (Number(gasWei) / 1e18) * input.nativePriceUsd;
  const gasCostInBase = usdToRaw(gasCostUsd, input.basePriceUsd, input.baseDecimals);
  const netProfit = grossProfit - premium - gasCostInBase;
  return {
    grossProfit,
    flashLoanPremium: premium,
    gasCostWei: gasWei,
    gasCostUsd,
    gasCostInBase,
    netProfit,
    grossProfitUsd: rawToUsd(grossProfit, input.baseDecimals, input.basePriceUsd),
    netProfitUsd: rawToUsd(netProfit, input.baseDecimals, input.basePriceUsd),
    premiumUsd: rawToUsd(premium, input.baseDecimals, input.basePriceUsd)
  };
}
