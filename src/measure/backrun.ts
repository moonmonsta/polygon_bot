/**
 * A large reserve change is the signal that someone just swapped.
 * The post-swap gap is the quote on that state. Whether it is gone
 * on the next block is the close check. Pending-tx decoding, when the
 * RPC allows it, only marks the pool so the same-block quote runs immediately.
 */

export interface ReserveMove {
  poolId: string;
  moveUsd: number;
}

export function parseReserves(fingerprint: string): Map<string, bigint> {
  const out = new Map<string, bigint>();
  if (!fingerprint.includes('=')) return out;
  for (const part of fingerprint.split(';')) {
    const [token, amount] = part.split('=');
    if (!token || amount === undefined) continue;
    try {
      out.set(token, BigInt(amount));
    } catch {
      // Ignore a malformed piece. The rest of the fingerprint still counts.
    }
  }
  return out;
}

export function reserveMoveUsd(
  before: string,
  after: string,
  priceOf: (token: string) => number,
  decimalsOf: (token: string) => number
): number {
  const previous = parseReserves(before);
  const next = parseReserves(after);
  let usd = 0;
  for (const [token, prev] of previous) {
    const updated = next.get(token);
    if (updated === undefined) continue;
    const price = priceOf(token);
    if (!(price > 0)) continue;
    const delta = updated > prev ? updated - prev : prev - updated;
    usd += (Number(delta) / 10 ** decimalsOf(token)) * price;
  }
  // A swap moves both sides. Halving avoids counting the same trade twice.
  return usd / 2;
}

export function largeMoves(
  before: Map<string, string>,
  after: Map<string, string>,
  priceOf: (token: string) => number,
  decimalsOf: (token: string) => number,
  thresholdUsd: number
): ReserveMove[] {
  const moves: ReserveMove[] = [];
  for (const [poolId, next] of after) {
    const prev = before.get(poolId);
    if (prev === undefined || prev === next) continue;
    const moveUsd = reserveMoveUsd(prev, next, priceOf, decimalsOf);
    if (moveUsd >= thresholdUsd) moves.push({ poolId, moveUsd });
  }
  moves.sort((a, b) => b.moveUsd - a.moveUsd);
  return moves;
}

/** The edge closed when the post-swap gross profit is gone or has collapsed. */
export function gapClosed(previousGapUsd: number, nextGapUsd: number | null): boolean {
  if (nextGapUsd === null) return false;
  if (previousGapUsd <= 0) return nextGapUsd <= 0;
  return nextGapUsd <= 0 || nextGapUsd < previousGapUsd * 0.2;
}
