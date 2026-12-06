/**
 * Trade-size search. The grid is quoted in parallel. Golden-section
 * refinement runs on the best bracket, where net profit is unimodal in size.
 */

export const SIZE_GRID_USD = [20, 50, 150, 400, 1_000, 2_500, 7_000, 20_000, 50_000];

const INV_PHI = 2 / (1 + Math.sqrt(5));

export function sizesWithinDepth(depthUsd: number, grid: number[] = SIZE_GRID_USD): number[] {
  const cap = Math.min(50_000, Math.max(0, depthUsd));
  const picked = grid.filter((size) => size <= cap);
  if (picked.length > 0) return picked;
  if (cap >= 5) return [Math.round(cap * 100) / 100];
  return [];
}

/** Max input notional as a fraction of each hop's input-token reserve. */
export function routeDepthUsd(
  hopReservesUsd: number[],
  fraction = 0.25
): number {
  const positive = hopReservesUsd.filter((value) => value > 0);
  if (positive.length === 0) return 0;
  return Math.min(...positive) * fraction;
}

/**
 * Maximize a unimodal function on [lo, hi]. `evaluate` is net profit.
 * Returns the best sampled point, which may be an endpoint.
 */
export function goldenSectionSearch(
  lo: number,
  hi: number,
  evaluate: (size: number) => number,
  iterations = 8
): { size: number; value: number } {
  if (!(hi > lo)) {
    const only = evaluate(lo);
    return { size: lo, value: only };
  }
  let left = lo;
  let right = hi;
  let x1 = right - (right - left) * INV_PHI;
  let x2 = left + (right - left) * INV_PHI;
  let f1 = evaluate(x1);
  let f2 = evaluate(x2);
  for (let i = 0; i < iterations; i++) {
    if (f1 > f2) {
      right = x2;
      x2 = x1;
      f2 = f1;
      x1 = right - (right - left) * INV_PHI;
      f1 = evaluate(x1);
    } else {
      left = x1;
      x1 = x2;
      f1 = f2;
      x2 = left + (right - left) * INV_PHI;
      f2 = evaluate(x2);
    }
  }
  return f1 >= f2 ? { size: x1, value: f1 } : { size: x2, value: f2 };
}

export interface SizedQuote {
  sizeUsd: number;
  netFlashUsd: number | null;
  netWalletUsd: number | null;
  walletCovered: boolean;
}

/** Pick the size that maximizes the requested funding mode. */
export function pickOptimalSize(points: SizedQuote[], mode: 'flash' | 'wallet' | 'both'): SizedQuote | null {
  const scored = points.map((point) => ({ point, score: scorePoint(point, mode) }));
  const usable = scored.filter((entry) => entry.score !== null) as { point: SizedQuote; score: number }[];
  if (usable.length === 0) return null;
  usable.sort((a, b) => b.score - a.score);
  return usable[0].point;
}

function scorePoint(point: SizedQuote, mode: 'flash' | 'wallet' | 'both'): number | null {
  if (mode === 'flash') return point.netFlashUsd;
  if (mode === 'wallet') return point.walletCovered ? point.netWalletUsd : null;
  const options = [point.netFlashUsd];
  if (point.walletCovered) options.push(point.netWalletUsd);
  const finite = options.filter((value): value is number => value !== null && Number.isFinite(value));
  if (finite.length === 0) return null;
  return Math.max(...finite);
}
