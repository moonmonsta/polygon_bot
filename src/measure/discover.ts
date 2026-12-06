import { ethers } from 'ethers';
import { PoolRef } from '../arbitrage/routeGeneration';
import {
  ADDRESSES,
  BALANCER_POOLS,
  CURVE_POOLS,
  TOKEN_BY_ADDRESS,
  TOKENS,
  V3_FEES
} from './catalog';
import { multicall } from './multicall';

export interface PoolMeta {
  dex: PoolRef['dex'];
  tokens: string[];
  pair?: string;
  router?: string;
  fee?: number;
  curveAddress?: string;
  curveIndexType?: 'int128' | 'uint256';
  balancerPoolId?: string;
  tokenIndex: Record<string, number>;
  reserves?: Record<string, bigint>;
}

export interface DiscoveredMarkets {
  pools: PoolRef[];
  meta: Map<string, PoolMeta>;
  prices: Map<string, number>;
  nativePriceUsd: number;
}

interface RawPool {
  id: string;
  dex: PoolRef['dex'];
  tokens: string[];
  reserves: bigint[];
  newness: number;
  meta: PoolMeta;
}

const factoryIface = new ethers.Interface(['function getPair(address,address) view returns (address)']);
const v3FactoryIface = new ethers.Interface(['function getPool(address,address,uint24) view returns (address)']);
const pairIface = new ethers.Interface([
  'function getReserves() view returns (uint112,uint112,uint32)',
  'function token0() view returns (address)'
]);
const erc20Iface = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
const curveIface = new ethers.Interface(['function balances(uint256) view returns (uint256)']);
const vaultIface = new ethers.Interface([
  'function getPoolTokens(bytes32) view returns (address[],uint256[],uint256)'
]);

const MIN_TVL_USD = 200;
const WMATIC = TOKENS.find((token) => token.symbol === 'WMATIC')!.address.toLowerCase();

export async function discoverMarkets(provider: ethers.Provider): Promise<DiscoveredMarkets> {
  const raw: RawPool[] = [];
  raw.push(...await discoverV2(provider));
  raw.push(...await discoverV3(provider));
  raw.push(...await discoverCurve(provider));
  raw.push(...await discoverBalancer(provider));

  const prices = priceTokens(raw);
  const nativePriceUsd = prices.get(WMATIC);
  if (!(nativePriceUsd && nativePriceUsd > 0)) {
    throw new Error('Could not price WMATIC from USDC pools. Refusing to guess a gas price.');
  }

  const pools: PoolRef[] = [];
  const meta = new Map<string, PoolMeta>();
  for (const pool of raw) {
    const tvlUsd = tvl(pool, prices);
    if (!(tvlUsd >= MIN_TVL_USD)) continue;
    pools.push({
      id: pool.id,
      dex: pool.dex,
      tokens: pool.tokens,
      tvlUsd,
      newness: pool.newness
    });
    const reserves: Record<string, bigint> = {};
    pool.tokens.forEach((token, index) => {
      reserves[token] = pool.reserves[index];
    });
    pool.meta.reserves = reserves;
    meta.set(pool.id, pool.meta);
  }

  if (pools.length < 4) {
    throw new Error(`Only found ${pools.length} priced pools. Refusing to scan an empty market.`);
  }
  return { pools, meta, prices, nativePriceUsd };
}

async function discoverV2(provider: ethers.Provider): Promise<RawPool[]> {
  const tokens = TOKENS.map((token) => token.address);
  const jobs: { dex: 'quickswap' | 'sushiswap'; factory: string; router: string; a: string; b: string }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j < tokens.length; j++) {
      jobs.push({ dex: 'quickswap', factory: ADDRESSES.quickswapFactory, router: ADDRESSES.quickswapRouter, a: tokens[i], b: tokens[j] });
      jobs.push({ dex: 'sushiswap', factory: ADDRESSES.sushiswapFactory, router: ADDRESSES.sushiswapRouter, a: tokens[i], b: tokens[j] });
    }
  }
  const found = await multicall(provider, jobs.map((job) => ({
    target: job.factory,
    data: factoryIface.encodeFunctionData('getPair', [job.a, job.b])
  })));

  const pairs: { job: (typeof jobs)[number]; pair: string }[] = [];
  found.forEach((row, index) => {
    if (!row.success || row.returnData === '0x') return;
    const pair = factoryIface.decodeFunctionResult('getPair', row.returnData)[0] as string;
    if (pair === ethers.ZeroAddress) return;
    pairs.push({ job: jobs[index], pair });
  });

  const reserveCalls = pairs.flatMap(({ pair }) => [
    { target: pair, data: pairIface.encodeFunctionData('token0') },
    { target: pair, data: pairIface.encodeFunctionData('getReserves') }
  ]);
  const reserveRows = await multicall(provider, reserveCalls);
  const pools: RawPool[] = [];

  pairs.forEach((entry, index) => {
    const tokenRow = reserveRows[index * 2];
    const reserveRow = reserveRows[index * 2 + 1];
    if (!tokenRow?.success || !reserveRow?.success) return;
    const token0 = (pairIface.decodeFunctionResult('token0', tokenRow.returnData)[0] as string).toLowerCase();
    const reserves = pairIface.decodeFunctionResult('getReserves', reserveRow.returnData);
    const reserve0 = reserves[0] as bigint;
    const reserve1 = reserves[1] as bigint;
    const a = entry.job.a.toLowerCase();
    const b = entry.job.b.toLowerCase();
    const reserveA = token0 === a ? reserve0 : token0 === b ? reserve1 : null;
    const reserveB = token0 === a ? reserve1 : token0 === b ? reserve0 : null;
    if (reserveA === null || reserveB === null || reserveA === 0n || reserveB === 0n) return;
    const longTail = [a, b].some((token) => TOKEN_BY_ADDRESS.get(token)?.kind === 'longtail');
    pools.push({
      id: `${entry.job.dex}:${entry.pair.toLowerCase()}`,
      dex: entry.job.dex,
      tokens: [a, b],
      reserves: [reserveA, reserveB],
      newness: longTail ? 0.55 : 0.05,
      meta: {
        dex: entry.job.dex,
        tokens: [a, b],
        pair: entry.pair,
        router: entry.job.router,
        tokenIndex: { [a]: 0, [b]: 1 }
      }
    });
  });
  return pools;
}

async function discoverV3(provider: ethers.Provider): Promise<RawPool[]> {
  const anchors = TOKENS.filter((token) => token.kind !== 'longtail').map((token) => token.address);
  const others = TOKENS.map((token) => token.address);
  const jobs: { a: string; b: string; fee: number }[] = [];
  for (const anchor of anchors) {
    for (const other of others) {
      if (anchor.toLowerCase() === other.toLowerCase()) continue;
      for (const fee of V3_FEES) jobs.push({ a: anchor, b: other, fee });
    }
  }
  const found = await multicall(provider, jobs.map((job) => ({
    target: ADDRESSES.uniswapV3Factory,
    data: v3FactoryIface.encodeFunctionData('getPool', [job.a, job.b, job.fee])
  })));

  const poolsIn: { a: string; b: string; fee: number; pool: string }[] = [];
  const seen = new Set<string>();
  found.forEach((row, index) => {
    if (!row.success || row.returnData === '0x') return;
    const pool = v3FactoryIface.decodeFunctionResult('getPool', row.returnData)[0] as string;
    if (pool === ethers.ZeroAddress) return;
    const key = `${pool.toLowerCase()}:${jobs[index].fee}`;
    if (seen.has(key)) return;
    seen.add(key);
    poolsIn.push({ ...jobs[index], pool });
  });

  const balanceCalls = poolsIn.flatMap((entry) => [
    { target: entry.a, data: erc20Iface.encodeFunctionData('balanceOf', [entry.pool]) },
    { target: entry.b, data: erc20Iface.encodeFunctionData('balanceOf', [entry.pool]) }
  ]);
  const balances = await multicall(provider, balanceCalls);
  const pools: RawPool[] = [];
  poolsIn.forEach((entry, index) => {
    const rowA = balances[index * 2];
    const rowB = balances[index * 2 + 1];
    if (!rowA?.success || !rowB?.success) return;
    const reserveA = erc20Iface.decodeFunctionResult('balanceOf', rowA.returnData)[0] as bigint;
    const reserveB = erc20Iface.decodeFunctionResult('balanceOf', rowB.returnData)[0] as bigint;
    if (reserveA === 0n || reserveB === 0n) return;
    const a = entry.a.toLowerCase();
    const b = entry.b.toLowerCase();
    const longTail = [a, b].some((token) => TOKEN_BY_ADDRESS.get(token)?.kind === 'longtail');
    pools.push({
      id: `uniswap_v3:${entry.pool.toLowerCase()}:${entry.fee}`,
      dex: 'uniswap_v3',
      tokens: [a, b],
      reserves: [reserveA, reserveB],
      newness: longTail ? 0.6 : 0.1,
      meta: {
        dex: 'uniswap_v3',
        tokens: [a, b],
        pair: entry.pool,
        fee: entry.fee,
        tokenIndex: { [a]: 0, [b]: 1 }
      }
    });
  });
  return pools;
}

async function discoverCurve(provider: ethers.Provider): Promise<RawPool[]> {
  const calls = CURVE_POOLS.flatMap((pool) =>
    pool.coins.map((_, index) => ({
      target: pool.address,
      data: curveIface.encodeFunctionData('balances', [index])
    }))
  );
  const rows = await multicall(provider, calls);
  const pools: RawPool[] = [];
  let cursor = 0;
  for (const spec of CURVE_POOLS) {
    const reserves: bigint[] = [];
    let ok = true;
    for (let i = 0; i < spec.coins.length; i++) {
      const row = rows[cursor++];
      if (!row?.success) {
        ok = false;
        reserves.push(0n);
        continue;
      }
      reserves.push(curveIface.decodeFunctionResult('balances', row.returnData)[0] as bigint);
    }
    if (!ok || reserves.some((reserve) => reserve === 0n)) continue;
    const tokens = spec.coins.map((coin) => coin.toLowerCase());
    const tokenIndex: Record<string, number> = {};
    tokens.forEach((token, index) => { tokenIndex[token] = index; });
    pools.push({
      id: spec.id,
      dex: 'curve',
      tokens,
      reserves,
      newness: spec.newness,
      meta: {
        dex: 'curve',
        tokens,
        curveAddress: spec.address,
        curveIndexType: spec.indexType,
        tokenIndex
      }
    });
  }
  return pools;
}

async function discoverBalancer(provider: ethers.Provider): Promise<RawPool[]> {
  const rows = await multicall(provider, BALANCER_POOLS.map((pool) => ({
    target: ADDRESSES.balancerVault,
    data: vaultIface.encodeFunctionData('getPoolTokens', [pool.poolId])
  })));
  const pools: RawPool[] = [];
  rows.forEach((row, index) => {
    if (!row.success) return;
    const decoded = vaultIface.decodeFunctionResult('getPoolTokens', row.returnData);
    const tokens = (decoded[0] as string[]).map((token) => token.toLowerCase());
    const reserves = decoded[1] as bigint[];
    if (tokens.length === 0 || reserves.some((reserve) => reserve === 0n)) return;
    const spec = BALANCER_POOLS[index];
    const tokenIndex: Record<string, number> = {};
    tokens.forEach((token, tokenIndexValue) => { tokenIndex[token] = tokenIndexValue; });
    pools.push({
      id: `balancer:${spec.poolId}`,
      dex: 'balancer',
      tokens,
      reserves,
      newness: spec.newness,
      meta: {
        dex: 'balancer',
        tokens,
        balancerPoolId: spec.poolId,
        tokenIndex
      }
    });
  });
  return pools;
}

function priceTokens(pools: RawPool[]): Map<string, number> {
  const prices = new Map<string, number>();
  for (const token of TOKENS) {
    if (token.kind === 'stable') prices.set(token.address.toLowerCase(), 1);
  }
  for (let pass = 0; pass < 5; pass++) {
    for (const pool of pools) {
      for (let i = 0; i < pool.tokens.length; i++) {
        for (let j = 0; j < pool.tokens.length; j++) {
          if (i === j) continue;
          const known = prices.get(pool.tokens[i]);
          if (known === undefined || prices.has(pool.tokens[j])) continue;
          const reserveKnown = pool.reserves[i];
          const reserveOther = pool.reserves[j];
          if (reserveKnown === 0n || reserveOther === 0n) continue;
          const decimalsKnown = TOKEN_BY_ADDRESS.get(pool.tokens[i])?.decimals;
          const decimalsOther = TOKEN_BY_ADDRESS.get(pool.tokens[j])?.decimals;
          if (decimalsKnown === undefined || decimalsOther === undefined) continue;
          const price = (human(reserveKnown, decimalsKnown) * known) / human(reserveOther, decimalsOther);
          if (Number.isFinite(price) && price > 0) prices.set(pool.tokens[j], price);
        }
      }
    }
  }
  return prices;
}

function tvl(pool: RawPool, prices: Map<string, number>): number {
  let total = 0;
  for (let i = 0; i < pool.tokens.length; i++) {
    const price = prices.get(pool.tokens[i]);
    const decimals = TOKEN_BY_ADDRESS.get(pool.tokens[i])?.decimals;
    if (price === undefined || decimals === undefined) return 0;
    total += human(pool.reserves[i], decimals) * price;
  }
  return total;
}

function human(raw: bigint, decimals: number): number {
  return Number(raw) / 10 ** decimals;
}
