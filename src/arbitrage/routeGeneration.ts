/**
 * Cycle search biased toward long-tail pools.
 * Smaller TVL, non-major tokens, newer pools, and Curve/Balancer hops rank higher.
 * A share of each result is still reserved for major pairs so those are logged too.
 */

export type Venue = 'quickswap' | 'sushiswap' | 'uniswap_v3' | 'curve' | 'balancer';

export interface PoolRef {
  id: string;
  dex: Venue;
  /** Token addresses. Compared case-insensitively. */
  tokens: string[];
  tvlUsd: number;
  /** 0 = old, 1 = new. Omitted pools are treated as unknown age. */
  newness?: number;
}

export interface RouteHop {
  poolId: string;
  dex: Venue;
  tokenIn: string;
  tokenOut: string;
}

export interface Route {
  id: string;
  hops: RouteHop[];
  /** Cycle including the return to the start token. Lowercase addresses. */
  tokens: string[];
  startToken: string;
  longTailScore: number;
  majorOnly: boolean;
  touchesCurveOrBalancer: boolean;
}

export interface GenerateRoutesOptions {
  majors: ReadonlySet<string>;
  startTokens: string[];
  maxHops: number;
  maxRoutes: number;
  /** Fraction of the returned routes that should be major-only, when any exist. */
  majorShare: number;
}

interface Edge {
  poolId: string;
  dex: Venue;
  tokenOut: string;
  score: number;
  majorPool: boolean;
}

export function scorePool(pool: PoolRef, majors: ReadonlySet<string>): number {
  const tokens = pool.tokens.map((token) => token.toLowerCase());
  const tvlScore = pool.tvlUsd > 0 ? 1 / (1 + Math.log10(pool.tvlUsd)) : 0.45;
  const nonMajor = tokens.filter((token) => !majors.has(token)).length;
  const tokenScore = tokens.length === 0 ? 0 : nonMajor / tokens.length;
  const venue = pool.dex === 'curve' || pool.dex === 'balancer' ? 0.35 : 0;
  const newness = Math.max(0, Math.min(1, pool.newness ?? 0)) * 0.4;
  return tvlScore + tokenScore + venue + newness;
}

function normalize(address: string): string {
  return address.toLowerCase();
}

function topEdges(edges: Edge[], limit: number, preferBackTo: ReadonlySet<string>): Edge[] {
  const sorted = [...edges].sort((a, b) => b.score - a.score);
  // Deep major books score low. Keep those edges so USDC/WETH is still reachable.
  const deepMajors = sorted.filter((edge) => edge.majorPool).slice(-3).reverse();
  const back = sorted.filter((edge) => preferBackTo.has(edge.tokenOut));
  const picked: Edge[] = [];
  const seen = new Set<string>();
  for (const edge of [...deepMajors, ...back.slice(0, 4), ...sorted]) {
    const key = `${edge.poolId}|${edge.tokenOut}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(edge);
    if (picked.length >= limit) break;
  }
  return picked;
}

export function generateRoutes(pools: PoolRef[], options: GenerateRoutesOptions): Route[] {
  const majors = new Set(Array.from(options.majors, normalize));
  const starts = new Set(options.startTokens.map(normalize));
  const poolById = new Map<string, PoolRef>();
  const adjacency = new Map<string, Edge[]>();

  const addEdge = (token: string, edge: Edge) => {
    const list = adjacency.get(token);
    if (list) list.push(edge);
    else adjacency.set(token, [edge]);
  };

  for (const pool of pools) {
    poolById.set(pool.id, pool);
    const tokens = pool.tokens.map(normalize);
    const score = scorePool(pool, majors);
    const majorPool = tokens.length > 0 && tokens.every((token) => majors.has(token));
    for (let i = 0; i < tokens.length; i++) {
      for (let j = 0; j < tokens.length; j++) {
        if (i === j) continue;
        addEdge(tokens[i], { poolId: pool.id, dex: pool.dex, tokenOut: tokens[j], score, majorPool });
      }
    }
  }

  const limited = new Map<string, Edge[]>();
  for (const [token, edges] of adjacency) {
    limited.set(token, topEdges(edges, 10, starts));
  }

  const routes: Route[] = [];
  const seen = new Set<string>();
  const maxHops = Math.max(2, Math.min(options.maxHops, 3));

  const pushRoute = (hops: RouteHop[], scoreSum: number) => {
    const id = hops.map((hop) => `${hop.dex}:${hop.poolId}:${hop.tokenIn}>${hop.tokenOut}`).join('|');
    if (seen.has(id)) return;
    seen.add(id);
    const tokens = [hops[0].tokenIn, ...hops.map((hop) => hop.tokenOut)];
    const touchesCurveOrBalancer = hops.some((hop) => hop.dex === 'curve' || hop.dex === 'balancer');
    const majorOnly = tokens.every((token) => majors.has(token));
    const average = scoreSum / hops.length;
    routes.push({
      id,
      hops,
      tokens,
      startToken: hops[0].tokenIn,
      longTailScore: average + (touchesCurveOrBalancer ? 0.15 : 0),
      majorOnly,
      touchesCurveOrBalancer
    });
  };

  for (const start of starts) {
    for (const first of limited.get(start) ?? []) {
      const firstHop: RouteHop = {
        poolId: first.poolId,
        dex: first.dex,
        tokenIn: start,
        tokenOut: first.tokenOut
      };
      for (const second of limited.get(first.tokenOut) ?? []) {
        if (second.poolId === first.poolId) continue;
        const secondHop: RouteHop = {
          poolId: second.poolId,
          dex: second.dex,
          tokenIn: first.tokenOut,
          tokenOut: second.tokenOut
        };
        if (second.tokenOut === start) {
          pushRoute([firstHop, secondHop], first.score + second.score);
          continue;
        }
        if (maxHops < 3) continue;
        for (const third of limited.get(second.tokenOut) ?? []) {
          if (third.poolId === first.poolId || third.poolId === second.poolId) continue;
          if (third.tokenOut !== start) continue;
          pushRoute(
            [firstHop, secondHop, { poolId: third.poolId, dex: third.dex, tokenIn: second.tokenOut, tokenOut: start }],
            first.score + second.score + third.score
          );
          if (routes.length >= 1500) break;
        }
        if (routes.length >= 1500) break;
      }
      if (routes.length >= 1500) break;
    }
  }

  routes.sort((a, b) => b.longTailScore - a.longTailScore);
  return mixInMajors(routes, options.maxRoutes, options.majorShare);
}

/** Keep discovery on the long tail, and still return major routes when they exist. */
export function mixInMajors(routes: Route[], maxRoutes: number, majorShare: number): Route[] {
  const cap = Math.max(0, maxRoutes);
  if (cap === 0) return [];
  const tail = routes.filter((route) => !route.majorOnly);
  const majors = routes.filter((route) => route.majorOnly);
  // Lowest long-tail score among majors is the deepest book. Log those, not the thinnest majors.
  const deepMajors = [...majors].sort((a, b) => a.longTailScore - b.longTailScore);
  const share = Math.min(1, Math.max(0, majorShare));
  const majorN = deepMajors.length === 0 ? 0 : Math.min(deepMajors.length, Math.max(1, Math.round(cap * share)));
  const tailN = Math.max(0, cap - majorN);
  return [...tail.slice(0, tailN), ...deepMajors.slice(0, majorN)];
}

/**
 * One block's scan window. Rotates through long-tail routes and always
 * keeps a major slice so blue-chip pairs are still logged.
 */
export function selectScanWindow(routes: Route[], offset: number, count: number, majorShare: number): Route[] {
  const majors = [...routes.filter((route) => route.majorOnly)].sort((a, b) => a.longTailScore - b.longTailScore);
  const tail = routes.filter((route) => !route.majorOnly);
  const majorN = majors.length === 0 ? 0 : Math.min(majors.length, Math.max(1, Math.round(count * majorShare)));
  const tailN = Math.max(0, count - majorN);
  const picked: Route[] = [];
  const seen = new Set<string>();
  if (tail.length > 0) {
    for (let i = 0; i < tailN; i++) {
      const route = tail[(offset + i) % tail.length];
      if (seen.has(route.id)) continue;
      seen.add(route.id);
      picked.push(route);
    }
  }
  for (const route of majors.slice(0, majorN)) {
    if (seen.has(route.id)) continue;
    seen.add(route.id);
    picked.push(route);
  }
  return picked;
}
