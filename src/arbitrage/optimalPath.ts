import { DEXQuotes, HopLeg } from '../types/ArbitrageTypes';
import { profitPercent } from './profitMath';

export interface OptimalPath {
  swapPath: string[][];
  dex1: string;
  dex2: string;
  profitable: boolean;
  profitPercentage: number;
  estimatedProfit: bigint;
  optimalLoanAmount: bigint;
  hops: HopLeg[];
}

const EMPTY: OptimalPath = {
  swapPath: [],
  dex1: '',
  dex2: '',
  profitable: false,
  profitPercentage: 0,
  estimatedProfit: 0n,
  optimalLoanAmount: 0n,
  hops: []
};

/**
 * Build an execution path from quoted hops.
 * A quote with no hop list is not profitable: the path is not invented.
 */
export function generateOptimalPath(quote: DEXQuotes): OptimalPath {
  const hops = quote.hops ?? [];
  if (hops.length === 0) return { ...EMPTY };

  const amountIn = hops[0].amountIn;
  const amountOut = hops[hops.length - 1].amountOut;
  const closed = hops[0].tokenIn.toLowerCase() === hops[hops.length - 1].tokenOut.toLowerCase();
  const gross = amountOut - amountIn;
  const profitable = closed && gross > 0n && hops.every((hop) => hop.amountOut > 0n);

  return {
    swapPath: hops.map((hop) => [hop.tokenIn, hop.tokenOut]),
    dex1: hops[0].dex,
    dex2: hops[hops.length - 1].dex,
    profitable,
    profitPercentage: profitPercent(amountIn, amountOut),
    estimatedProfit: gross > 0n ? gross : 0n,
    optimalLoanAmount: amountIn,
    hops
  };
}

/** Pick the size whose quoted hops return the most absolute gross profit. */
export function selectOptimalPath(candidates: HopLeg[][]): OptimalPath | null {
  let best: OptimalPath | null = null;
  for (const hops of candidates) {
    if (hops.length === 0) continue;
    const path = generateOptimalPath(quoteFromHops(hops));
    if (!best || path.estimatedProfit > best.estimatedProfit) best = path;
  }
  return best && best.hops.length > 0 ? best : null;
}

export function quoteFromHops(hops: HopLeg[]): DEXQuotes {
  const first = hops[0];
  const last = hops[hops.length - 1];
  return {
    pair: `${first.tokenIn}-${last.tokenOut}`,
    baseToken: { symbol: 'IN', address: first.tokenIn, decimals: 18 },
    quoteToken: { symbol: 'OUT', address: first.tokenOut, decimals: 18 },
    from: first.tokenIn,
    to: last.tokenOut,
    amountIn: first.amountIn,
    amountOut: last.amountOut,
    quickswap: { forwardOut: 0n, reverseOut: 0n },
    sushiswap: { forwardOut: 0n, reverseOut: 0n },
    entropyFactor: 0,
    hops,
    profitPercentage: profitPercent(first.amountIn, last.amountOut)
  };
}
