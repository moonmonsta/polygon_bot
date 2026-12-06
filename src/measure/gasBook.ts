import { readFileSync } from 'fs';
import { estimateRouteGas } from '../arbitrage/profitMath';

export interface GasShape {
  owned: number;
  flash: number;
}

export interface GasBook {
  source: 'fork' | 'hop-model';
  flashOverhead: number;
  shapes: Record<string, GasShape>;
}

export function loadGasBook(path: string): GasBook | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as GasBook;
    if (!parsed || typeof parsed.flashOverhead !== 'number' || !parsed.shapes) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Gas for one ArbitrageCore call. Fork measurements win. An unseen shape
 * is scaled from a measured 2-hop, then from the hop model.
 */
export function gasUnitsFor(dexes: string[], book: GasBook | null, mode: 'flash' | 'wallet'): bigint {
  const key = dexes.join(',');
  const known = book?.shapes[key];
  if (known) return BigInt(mode === 'flash' ? known.flash : known.owned);

  if (book && book.flashOverhead > 0) {
    const entries = Object.entries(book.shapes);
    const exotic = dexes.some((dex) => dex === 'curve' || dex === 'balancer' || dex === 'uniswap_v3');
    const preferred = entries.find(([key]) => {
      const parts = key.split(',');
      const sameLength = parts.length === dexes.length;
      const sameClass = !exotic || parts.some((part) => part === 'curve' || part === 'balancer' || part === 'uniswap_v3');
      return sameLength && sameClass;
    }) ?? entries.find(([key]) => key.split(',').length === dexes.length) ?? entries[0];
    if (preferred) {
      const [key, sample] = preferred;
      const perHop = sample.owned / Math.max(1, key.split(',').length);
      const owned = Math.max(120_000, Math.round(perHop * dexes.length));
      return BigInt(mode === 'flash' ? owned + book.flashOverhead : owned);
    }
  }

  const modeled = Number(estimateRouteGas(dexes));
  if (mode === 'wallet') return BigInt(Math.max(modeled - (book?.flashOverhead || 180_000), 120_000));
  return BigInt(modeled);
}
