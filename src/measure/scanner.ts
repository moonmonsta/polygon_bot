import { appendFile, mkdir } from 'fs/promises';
import { dirname } from 'path';
import { ethers } from 'ethers';
import { BroadcastHop } from '../arbitrage/broadcast';
import { computeProfit, rawToUsd, usdToRaw } from '../arbitrage/profitMath';
import { Route, generateRoutes, selectScanWindow } from '../arbitrage/routeGeneration';
import { RuntimeEnv, rpcHost } from '../config/env';
import { gapClosed, largeMoves } from './backrun';
import { GasBook, gasUnitsFor, loadGasBook } from './gasBook';
import { pickOptimalSize, routeDepthUsd, sizesWithinDepth, SizedQuote } from './sizing';
import { logger } from '../utils/Logger';
import { ADDRESSES, MAJOR_ADDRESSES, START_TOKENS, TOKEN_BY_ADDRESS, checksum, symbolFor } from './catalog';
import { DiscoveredMarkets, PoolMeta, discoverMarkets } from './discover';
import { multicall } from './multicall';
import { OpportunityRecord } from './types';

const QUOTE_SENDER = '0x0000000000000000000000000000000000000001';
const PERSIST_SCANS = 4;

const v2RouterIface = new ethers.Interface([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)'
]);
const v3QuoterIface = new ethers.Interface([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)'
]);
const curveIntIface = new ethers.Interface([
  'function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)'
]);
const curveUintIface = new ethers.Interface([
  'function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)'
]);
const vaultIface = new ethers.Interface([
  'function queryBatchSwap(uint8 kind, (bytes32 poolId, uint256 assetInIndex, uint256 assetOutIndex, uint256 amount, bytes userData)[] swaps, address[] assets, (address sender, bool fromInternalBalance, address recipient, bool toInternalBalance) funds) returns (int256[] assetDeltas)',
  'function getPoolTokens(bytes32 poolId) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)'
]);
const pairIface = new ethers.Interface([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)'
]);
const erc20Iface = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
const curveBalIface = new ethers.Interface(['function balances(uint256) view returns (uint256)']);
const aaveIface = new ethers.Interface(['function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)']);

export interface SimulatedHop extends BroadcastHop {
  pool: string;
  amountIn: bigint;
}

export interface SimulatedOpportunity {
  record: OpportunityRecord;
  hops: SimulatedHop[];
  startToken: string;
  amountIn: bigint;
  quotedOut: bigint;
  premiumBps: number;
}

interface Job {
  route: Route;
  size: bigint;
  amounts: bigint[];
  failed: boolean;
  reason: string;
  quoted: SimulatedHop[];
  trigger: 'scan' | 'backrun';
  moveUsd: number;
}

interface Pending {
  block: number;
  fingerprints: Map<string, string>;
  record: OpportunityRecord;
  recheck?: { route: Route; size: bigint; gapUsd: number };
}

interface EncodedCall {
  target: string;
  data: string;
  decode: (returnData: string) => bigint;
}

export function makeProvider(url: string): ethers.JsonRpcProvider {
  return new ethers.JsonRpcProvider(url, 137, { staticNetwork: true });
}

export class OpportunityScanner {
  private routes: Route[] = [];
  private meta = new Map<string, PoolMeta>();
  private prices = new Map<string, number>();
  private nativePriceUsd = 0;
  private premiumBps = -1;
  private offset = 0;
  private scansOnWindow = 0;
  private timer: NodeJS.Timeout | null = null;
  private ws: ethers.WebSocketProvider | null = null;
  private scanning = false;
  private queued: number | null = null;
  private stopped = false;
  private lastScanned = 0;
  private blocksScanned = 0;
  private candidatesLogged = 0;
  private simulationsSucceeded = 0;
  private bestNetUsd = Number.NEGATIVE_INFINITY;
  private pending: Pending[] = [];
  private persistence = new Map<string, { block: number; count: number }>();
  private writing: Promise<void> = Promise.resolve();
  private gasBook: GasBook | null = null;
  private walletBudgetUsd = 0;
  private previousFingerprints = new Map<string, string>();
  private pendingSupported = false;
  private pendingQueue: string[] = [];
  private drainingPending = false;
  private hotPools = new Map<string, number>();

  constructor(
    private readonly env: RuntimeEnv,
    private readonly provider: ethers.Provider,
    private readonly onSimulated?: (opportunity: SimulatedOpportunity) => Promise<void>
  ) {}

  async start(): Promise<void> {
    const markets = await discoverMarkets(this.provider);
    this.installMarkets(markets);
    this.premiumBps = await this.readPremium();
    this.gasBook = loadGasBook(this.env.gasBookPath);
    this.walletBudgetUsd = await this.readWalletBudget();
    const tail = this.routes.filter((route) => !route.majorOnly).length;
    logger.info(
      `Discovered ${markets.pools.length} pools and ${this.routes.length} routes ` +
      `(${tail} long-tail, ${this.routes.length - tail} major). ` +
      `Aave premium ${this.premiumBps} bps. WMATIC $${this.nativePriceUsd.toFixed(4)}.`
    );
    logger.info(
      `Funding ${this.env.funding}, wallet budget $${this.walletBudgetUsd.toFixed(0)}. ` +
      `Gas source ${this.gasBook ? 'fork:' + this.gasBook.source : 'hop-model'}.`
    );
    logger.info(`Writing candidates to ${this.env.logPath}`);

    if (this.env.rpcWsUrl) {
      try {
        this.ws = new ethers.WebSocketProvider(this.env.rpcWsUrl, 137, { staticNetwork: true });
        this.ws.on('block', (blockNumber: number) => {
          void this.onBlock(blockNumber);
        });
        this.ws.on('error', (error: Error) => {
          logger.error(`WebSocket error: ${error.message}`);
        });
        this.ws.on('pending', (hash: string) => {
          this.pendingSupported = true;
          if (this.pendingQueue.length < 40) this.pendingQueue.push(hash);
          void this.drainPending();
        });
        logger.info(`Listening for blocks on WebSocket ${rpcHost(this.env.rpcWsUrl)}`);
        logger.info('Pending-transaction subscription requested. It is used only when this RPC delivers them.');
      } catch (error) {
        logger.warn(`WebSocket failed, polling instead: ${error instanceof Error ? error.message : String(error)}`);
        this.ws = null;
      }
    }
    const head = await this.provider.getBlockNumber();
    this.timer = setInterval(() => {
      void this.poll();
    }, 2000);
    if (!this.ws) logger.info(`Polling ${rpcHost(this.env.rpcUrl)} for new blocks`);
    else logger.info('Polling is also on, so a dropped websocket does not stop the run.');
    void this.onBlock(head);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    while (this.scanning) {
      await sleep(50);
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      await this.ws.destroy();
      this.ws = null;
    }
    for (const item of this.pending) {
      item.record.poolStateChangedNextBlock = null;
      await this.append(item.record);
    }
    this.pending = [];
    await this.writing;
  }

  getStatistics(): {
    mode: string;
    blocksScanned: number;
    candidatesLogged: number;
    simulationsSucceeded: number;
    bestNetUsd: number | null;
    routes: number;
    pools: number;
    premiumBps: number;
    running: boolean;
  } {
    return {
      mode: this.env.dryRun ? 'dry-run' : 'live',
      blocksScanned: this.blocksScanned,
      candidatesLogged: this.candidatesLogged,
      simulationsSucceeded: this.simulationsSucceeded,
      bestNetUsd: Number.isFinite(this.bestNetUsd) ? this.bestNetUsd : null,
      routes: this.routes.length,
      pools: this.meta.size,
      premiumBps: this.premiumBps,
      running: !this.stopped
    };
  }

  private installMarkets(markets: DiscoveredMarkets): void {
    this.meta = markets.meta;
    this.prices = markets.prices;
    this.nativePriceUsd = markets.nativePriceUsd;
    this.routes = generateRoutes(markets.pools, {
      majors: MAJOR_ADDRESSES,
      startTokens: START_TOKENS,
      maxHops: 3,
      maxRoutes: 80,
      majorShare: 0.2
    });
    if (this.routes.length === 0) {
      throw new Error('Route generation produced nothing. Refusing to scan.');
    }
  }

  private async readPremium(): Promise<number> {
    const pool = new ethers.Contract(ADDRESSES.aaveV3Pool, aaveIface, this.provider);
    const premium = Number(await pool.FLASHLOAN_PREMIUM_TOTAL());
    if (!Number.isInteger(premium) || premium < 0 || premium > 1000) {
      throw new Error(`Refusing to scan with an unreadable Aave premium (${premium}).`);
    }
    return premium;
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    try {
      const head = await this.provider.getBlockNumber();
      if (head > this.lastScanned) void this.onBlock(head);
    } catch (error) {
      logger.warn(`Block poll failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async onBlock(blockNumber: number): Promise<void> {
    if (this.stopped) return;
    if (this.scanning) {
      this.queued = blockNumber;
      return;
    }
    this.scanning = true;
    try {
      await this.resolvePending(blockNumber);
      if (!this.stopped && blockNumber > this.lastScanned) {
        await this.scan(blockNumber);
        this.lastScanned = blockNumber;
      }
    } catch (error) {
      logger.error(`Block ${blockNumber} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.scanning = false;
      const next = this.queued;
      this.queued = null;
      if (next !== null && next > blockNumber && !this.stopped) {
        void this.onBlock(next);
      }
    }
  }

  private async scan(blockNumber: number): Promise<void> {
    const watched = Array.from(new Set(this.routes.flatMap((route) => route.hops.map((hop) => hop.poolId)))).slice(0, 90);
    const [fingerprints, fee] = await Promise.all([
      this.readFingerprints(watched, blockNumber),
      this.provider.getFeeData()
    ]);
    const gasPrice = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
    if (gasPrice <= 0n) {
      throw new Error('Refusing to score the block without a gas price.');
    }

    const moves = largeMoves(
      this.previousFingerprints,
      fingerprints,
      (token) => this.prices.get(token) ?? 0,
      (token) => TOKEN_BY_ADDRESS.get(token)?.decimals ?? 18,
      this.env.backrunMinUsd
    );
    this.previousFingerprints = new Map(fingerprints);
    const moveByPool = new Map(moves.map((move) => [move.poolId, move.moveUsd]));
    for (const [poolId, moveUsd] of this.hotPools) moveByPool.set(poolId, Math.max(moveByPool.get(poolId) ?? 0, moveUsd));
    this.hotPools.clear();

    const backrunRoutes = this.routes
      .filter((route) => route.hops.some((hop) => moveByPool.has(hop.poolId)))
      .slice(0, 3);
    const backrunIds = new Set(backrunRoutes.map((route) => route.id));
    const window = dedupeRoutes([
      ...backrunRoutes,
      ...selectScanWindow(this.routes, this.offset, this.env.scanRoutes, 0.25)
    ]).slice(0, this.env.scanRoutes + backrunRoutes.length);

    const jobs: Job[] = [];
    for (const route of window) {
      const trigger = backrunIds.has(route.id) ? 'backrun' as const : 'scan' as const;
      const moveUsd = Math.max(0, ...route.hops.map((hop) => moveByPool.get(hop.poolId) ?? 0));
      for (const size of this.sizesForRoute(route)) {
        jobs.push(this.makeJob(route, size, trigger, moveUsd));
      }
    }

    await this.quoteAll(jobs, blockNumber);
    const chosen = this.winners(jobs, gasPrice);
    const refined = await this.refineBest(chosen, blockNumber, gasPrice);
    if (refined) {
      const index = chosen.findIndex((job) => job.route.id === refined.route.id);
      if (index >= 0) chosen[index] = refined;
    }

    let best = Number.NEGATIVE_INFINITY;
    let ok = 0;
    let backruns = 0;
    for (const job of chosen) {
      const succeeded = this.jobOk(job);
      const record = this.toRecord(job, blockNumber, gasPrice, succeeded, refined?.route.id === job.route.id);
      const gross = succeeded ? BigInt(record.quotedGrossProfit.raw) : 0n;
      record.blocksPersisted = this.observePersistence(job.route.id, blockNumber, succeeded && gross > 0n);
      const fps = new Map<string, string>();
      for (const hop of job.route.hops) {
        const fingerprint = fingerprints.get(hop.poolId);
        if (fingerprint !== undefined) fps.set(hop.poolId, fingerprint);
      }
      const gap = record.backrun?.postSwapGapUsd ?? null;
      this.pending.push({
        block: blockNumber,
        fingerprints: fps,
        record,
        recheck: record.trigger === 'backrun' && gap !== null && gap > 0
          ? { route: job.route, size: job.size, gapUsd: gap }
          : undefined
      });
      if (record.trigger === 'backrun') backruns += 1;
      if (record.simulationSucceeded) {
        ok += 1;
        this.simulationsSucceeded += 1;
        const net = record.netProfit.usd ?? Number.NEGATIVE_INFINITY;
        if (net > best) best = net;
        if (net > this.bestNetUsd) this.bestNetUsd = net;
        if (this.onSimulated && (record.netProfit.usd ?? 0) > 0) {
          try {
            await this.onSimulated({
              record,
              hops: job.quoted,
              startToken: checksum(job.route.startToken),
              amountIn: job.size,
              quotedOut: job.amounts[job.amounts.length - 1],
              premiumBps: this.premiumBps
            });
          } catch (error) {
            logger.error(`Live callback failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }

    this.blocksScanned += 1;
    this.scansOnWindow += 1;
    if (this.scansOnWindow >= PERSIST_SCANS) {
      this.offset += Math.max(1, this.env.scanRoutes - 2);
      this.scansOnWindow = 0;
    }
    const bestText = Number.isFinite(best) ? `$${best.toFixed(4)}` : 'n/a';
    logger.info(
      `Block ${blockNumber}: ${chosen.length} routes, ${ok} simulations ok, best net ${bestText}` +
      (backruns ? `, ${backruns} backrun` : '')
    );
  }

  private async quoteAll(jobs: Job[], blockNumber: number): Promise<void> {
    for (let hopIndex = 0; hopIndex < 3; hopIndex++) {
      const calls: { target: string; data: string }[] = [];
      const owners: { job: Job; hopIndex: number; decode: (returnData: string) => bigint }[] = [];
      for (const job of jobs) {
        if (job.failed || hopIndex >= job.route.hops.length) continue;
        const hop = job.route.hops[hopIndex];
        const encoded = encodeHopQuote(this.meta.get(hop.poolId), hop.tokenIn, hop.tokenOut, job.amounts[hopIndex]);
        if (!encoded) {
          job.failed = true;
          job.reason = `no quoter for ${hop.dex}`;
          continue;
        }
        calls.push({ target: encoded.target, data: encoded.data });
        owners.push({ job, hopIndex, decode: encoded.decode });
      }
      if (calls.length === 0) break;
      const rows = await multicall(this.provider, calls, blockNumber);
      rows.forEach((row, index) => {
        const owner = owners[index];
        if (!row.success || row.returnData === '0x') {
          owner.job.failed = true;
          owner.job.reason = 'eth_call reverted';
          return;
        }
        try {
          const amountOut = owner.decode(row.returnData);
          if (amountOut <= 0n) {
            owner.job.failed = true;
            owner.job.reason = 'zero amountOut';
            return;
          }
          const hop = owner.job.route.hops[owner.hopIndex];
          owner.job.amounts.push(amountOut);
          owner.job.quoted.push(quotedHop(this.meta.get(hop.poolId), hop, owner.job.amounts[owner.hopIndex], amountOut));
        } catch (error) {
          owner.job.failed = true;
          owner.job.reason = error instanceof Error ? error.message : 'decode failed';
        }
      });
    }
  }

  private toRecord(job: Job, blockNumber: number, gasPrice: bigint, succeeded: boolean, refined: boolean): OpportunityRecord {
    const token = TOKEN_BY_ADDRESS.get(job.route.startToken);
    const decimals = token?.decimals ?? 18;
    const symbol = token?.symbol ?? symbolFor(job.route.startToken);
    const basePrice = this.prices.get(job.route.startToken) ?? 0;
    const hops = job.route.hops.map((hop) => {
      const meta = this.meta.get(hop.poolId);
      return {
        dex: hop.dex,
        pool: meta?.pair ?? meta?.curveAddress ?? meta?.balancerPoolId ?? hop.poolId,
        tokenIn: symbolFor(hop.tokenIn),
        tokenOut: symbolFor(hop.tokenOut),
        fee: meta?.fee
      };
    });
    const base = {
      timestamp: new Date().toISOString(),
      block: blockNumber,
      route: {
        id: job.route.id,
        tokens: job.route.tokens.map(symbolFor),
        tokenAddresses: job.route.tokens,
        hops,
        longTailScore: job.route.longTailScore,
        majorOnly: job.route.majorOnly,
        touchesCurveOrBalancer: job.route.touchesCurveOrBalancer
      },
      size: {
        raw: job.size.toString(),
        decimals,
        symbol,
        usd: basePrice > 0 ? rawToUsd(job.size, decimals, basePrice) : null
      },
      blocksPersisted: 0,
      poolStateChangedNextBlock: null as boolean | null,
      trigger: job.trigger,
      gasSource: this.gasBook ? 'fork' as const : 'hop-model' as const,
      sizeSearch: {
        method: refined ? 'grid+golden' as const : 'grid' as const,
        depthUsd: this.depthUsd(job.route),
        points: sizesWithinDepth(this.depthUsd(job.route)).length,
        optimalUsd: basePrice > 0 ? rawToUsd(job.size, decimals, basePrice) : null
      }
    };

    if (!succeeded || !(basePrice > 0)) {
      return {
        ...base,
        quotedGrossProfit: { raw: '0', usd: null },
        gas: { estimate: '0', costWei: '0', costUsd: null },
        flashLoanPremium: { raw: '0', bps: this.premiumBps, usd: null },
        netProfit: { raw: '0', usd: null },
        simulationSucceeded: false,
        failureReason: job.reason || (basePrice > 0 ? 'simulation failed' : 'missing base token price'),
        backrun: job.trigger === 'backrun' ? {
          pool: this.poolAddress(job.route),
          moveUsd: job.moveUsd,
          postSwapGapUsd: null,
          closedSameBlock: null,
          closedNextBlock: null
        } : null
      };
    }

    const amountOut = job.amounts[job.amounts.length - 1];
    const dexes = job.route.hops.map((hop) => hop.dex);
    const flashGas = gasUnitsFor(dexes, this.gasBook, 'flash');
    const walletGas = gasUnitsFor(dexes, this.gasBook, 'wallet');
    const flash = computeProfit({
      amountIn: job.size,
      amountOut,
      premiumBps: this.premiumBps,
      gasUnits: flashGas,
      gasPriceWei: gasPrice,
      nativePriceUsd: this.nativePriceUsd,
      baseDecimals: decimals,
      basePriceUsd: basePrice
    });
    const wallet = computeProfit({
      amountIn: job.size,
      amountOut,
      premiumBps: 0,
      gasUnits: walletGas,
      gasPriceWei: gasPrice,
      nativePriceUsd: this.nativePriceUsd,
      baseDecimals: decimals,
      basePriceUsd: basePrice
    });
    const sizeUsd = rawToUsd(job.size, decimals, basePrice);
    const covered = sizeUsd <= this.walletBudgetUsd;
    const walletWins = covered && this.env.funding !== 'flash'
      && (this.env.funding === 'wallet' || wallet.netProfitUsd >= flash.netProfitUsd);
    const chosen = walletWins ? wallet : flash;
    const chosenIsWallet = walletWins;
    return {
      ...base,
      quotedGrossProfit: { raw: flash.grossProfit.toString(), usd: flash.grossProfitUsd },
      gas: {
        estimate: (chosenIsWallet ? walletGas : flashGas).toString(),
        costWei: (chosenIsWallet ? wallet.gasCostWei : flash.gasCostWei).toString(),
        costUsd: chosenIsWallet ? wallet.gasCostUsd : flash.gasCostUsd
      },
      flashLoanPremium: {
        raw: (chosenIsWallet ? 0n : flash.flashLoanPremium).toString(),
        bps: chosenIsWallet ? 0 : this.premiumBps,
        usd: chosenIsWallet ? 0 : flash.premiumUsd
      },
      netProfit: { raw: chosen.netProfit.toString(), usd: chosen.netProfitUsd },
      simulationSucceeded: true,
      funding: {
        mode: this.env.funding,
        walletBudgetUsd: this.walletBudgetUsd,
        flash: { netUsd: flash.netProfitUsd, gasUnits: flashGas.toString(), premiumUsd: flash.premiumUsd },
        wallet: { netUsd: covered ? wallet.netProfitUsd : null, gasUnits: walletGas.toString(), covered }
      },
      backrun: job.trigger === 'backrun' ? {
        pool: this.poolAddress(job.route),
        moveUsd: job.moveUsd,
        postSwapGapUsd: flash.grossProfitUsd,
        closedSameBlock: flash.grossProfitUsd <= 0,
        closedNextBlock: null
      } : null
    };
  }

  private sizesForRoute(route: Route): bigint[] {
    const price = this.prices.get(route.startToken) ?? 0;
    const decimals = TOKEN_BY_ADDRESS.get(route.startToken)?.decimals ?? 18;
    if (!(price > 0)) return [];
    return sizesWithinDepth(this.depthUsd(route))
      .map((usd) => usdToRaw(usd, price, decimals))
      .filter((size) => size > 0n);
  }

  private depthUsd(route: Route): number {
    const hopUsd = route.hops.map((hop) => {
      const reserve = this.meta.get(hop.poolId)?.reserves?.[hop.tokenIn.toLowerCase()];
      const price = this.prices.get(hop.tokenIn.toLowerCase()) ?? 0;
      const decimals = TOKEN_BY_ADDRESS.get(hop.tokenIn.toLowerCase())?.decimals ?? 18;
      return reserve && price > 0 ? rawToUsd(reserve, decimals, price) : 0;
    });
    return routeDepthUsd(hopUsd, 0.25);
  }

  private makeJob(route: Route, size: bigint, trigger: 'scan' | 'backrun', moveUsd: number): Job {
    return { route, size, amounts: [size], failed: false, reason: '', quoted: [], trigger, moveUsd };
  }

  private jobOk(job: Job): boolean {
    return !job.failed && job.amounts.length === job.route.hops.length + 1;
  }

  private scoreJob(job: Job, gasPrice: bigint): number | null {
    if (!this.jobOk(job)) return null;
    const price = this.prices.get(job.route.startToken) ?? 0;
    const decimals = TOKEN_BY_ADDRESS.get(job.route.startToken)?.decimals ?? 18;
    if (!(price > 0)) return null;
    const dexes = job.route.hops.map((hop) => hop.dex);
    const amountOut = job.amounts[job.amounts.length - 1];
    const flash = computeProfit({
      amountIn: job.size, amountOut, premiumBps: this.premiumBps,
      gasUnits: gasUnitsFor(dexes, this.gasBook, 'flash'), gasPriceWei: gasPrice,
      nativePriceUsd: this.nativePriceUsd, baseDecimals: decimals, basePriceUsd: price
    });
    const wallet = computeProfit({
      amountIn: job.size, amountOut, premiumBps: 0,
      gasUnits: gasUnitsFor(dexes, this.gasBook, 'wallet'), gasPriceWei: gasPrice,
      nativePriceUsd: this.nativePriceUsd, baseDecimals: decimals, basePriceUsd: price
    });
    const covered = rawToUsd(job.size, decimals, price) <= this.walletBudgetUsd;
    const point: SizedQuote = {
      sizeUsd: rawToUsd(job.size, decimals, price),
      netFlashUsd: flash.netProfitUsd,
      netWalletUsd: covered ? wallet.netProfitUsd : null,
      walletCovered: covered
    };
    const best = pickOptimalSize([point], this.env.funding);
    if (!best) return null;
    return this.env.funding === 'wallet'
      ? best.netWalletUsd
      : this.env.funding === 'flash'
        ? best.netFlashUsd
        : Math.max(best.netFlashUsd ?? Number.NEGATIVE_INFINITY, best.walletCovered ? best.netWalletUsd ?? Number.NEGATIVE_INFINITY : Number.NEGATIVE_INFINITY);
  }

  private winners(jobs: Job[], gasPrice: bigint): Job[] {
    const byRoute = new Map<string, Job[]>();
    for (const job of jobs) {
      const list = byRoute.get(job.route.id) ?? [];
      list.push(job);
      byRoute.set(job.route.id, list);
    }
    const chosen: Job[] = [];
    for (const group of byRoute.values()) {
      let best: Job | null = null;
      let bestScore = Number.NEGATIVE_INFINITY;
      for (const job of group) {
        const score = this.scoreJob(job, gasPrice);
        if (score !== null && score > bestScore) {
          best = job;
          bestScore = score;
        }
      }
      chosen.push(best ?? group[0]);
    }
    return chosen;
  }

  private async refineBest(chosen: Job[], blockNumber: number, gasPrice: bigint): Promise<Job | null> {
    let best: Job | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const job of chosen) {
      const score = this.scoreJob(job, gasPrice);
      if (score !== null && score > bestScore) {
        best = job;
        bestScore = score;
      }
    }
    if (!best) return null;
    const price = this.prices.get(best.route.startToken) ?? 0;
    const decimals = TOKEN_BY_ADDRESS.get(best.route.startToken)?.decimals ?? 18;
    if (!(price > 0)) return null;
    const grid = sizesWithinDepth(this.depthUsd(best.route));
    const bestUsd = rawToUsd(best.size, decimals, price);
    const index = grid.findIndex((size) => Math.abs(size - bestUsd) / Math.max(size, 1) < 0.15);
    if (index <= 0 || index >= grid.length - 1) return null;
    const lo = grid[index - 1];
    const hi = grid[index + 1];
    let winner = best;
    let winnerScore = bestScore;
    const evaluate = async (usd: number): Promise<void> => {
      const job = this.makeJob(best!.route, usdToRaw(usd, price, decimals), best!.trigger, best!.moveUsd);
      await this.quoteAll([job], blockNumber);
      const score = this.scoreJob(job, gasPrice);
      if (score !== null && score > winnerScore) {
        winner = job;
        winnerScore = score;
      }
    };
    // Four golden-section samples inside the winning grid bracket.
    let left = lo;
    let right = hi;
    for (let i = 0; i < 4; i++) {
      const span = right - left;
      const x1 = right - span * 0.618;
      const x2 = left + span * 0.618;
      await evaluate(x1);
      await evaluate(x2);
      if (x1 > left && x2 < right) {
        if (rawToUsd(winner.size, decimals, price) < (x1 + x2) / 2) right = x2;
        else left = x1;
      }
    }
    return winner === best ? null : winner;
  }

  private poolAddress(route: Route): string {
    const hop = route.hops[0];
    const meta = hop ? this.meta.get(hop.poolId) : undefined;
    return meta?.pair ?? meta?.curveAddress ?? meta?.balancerPoolId ?? hop?.poolId ?? '';
  }

  private async readWalletBudget(): Promise<number> {
    if (!this.env.walletAddress) return this.env.walletBudgetUsd;
    const abi = ['function balanceOf(address) view returns (uint256)'];
    let usd = 0;
    for (const token of TOKEN_BY_ADDRESS.values()) {
      if (token.kind !== 'stable') continue;
      try {
        const contract = new ethers.Contract(token.address, abi, this.provider);
        const balance = await contract.balanceOf(this.env.walletAddress) as bigint;
        usd += rawToUsd(balance, token.decimals, 1);
      } catch (error) {
        logger.warn(`Balance read failed for ${token.symbol}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    logger.info(`Wallet ${this.env.walletAddress} stable balance about $${usd.toFixed(2)}.`);
    return usd;
  }

  private async drainPending(): Promise<void> {
    if (this.drainingPending) return;
    this.drainingPending = true;
    const routers = new Map<string, 'quickswap' | 'sushiswap'>([
      [ADDRESSES.quickswapRouter.toLowerCase(), 'quickswap'],
      [ADDRESSES.sushiswapRouter.toLowerCase(), 'sushiswap']
    ]);
    const swapIface = new ethers.Interface([
      'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)'
    ]);
    try {
      while (this.pendingQueue.length > 0 && !this.stopped) {
        const hash = this.pendingQueue.shift();
        if (!hash) break;
        try {
          const tx = await this.provider.getTransaction(hash);
          if (!tx?.to || !tx.data) continue;
          const dex = routers.get(tx.to.toLowerCase());
          if (!dex) continue;
          const parsed = swapIface.parseTransaction({ data: tx.data, value: tx.value });
          if (!parsed) continue;
          const amountIn = parsed.args[0] as bigint;
          const path = parsed.args[2] as string[];
          if (path.length < 2) continue;
          const tokenIn = path[0].toLowerCase();
          const price = this.prices.get(tokenIn) ?? 0;
          const decimals = TOKEN_BY_ADDRESS.get(tokenIn)?.decimals ?? 18;
          const usd = price > 0 ? rawToUsd(amountIn, decimals, price) : 0;
          if (usd < this.env.backrunMinUsd) continue;
          for (let i = 0; i < path.length - 1; i++) {
            const a = path[i].toLowerCase();
            const b = path[i + 1].toLowerCase();
            for (const [poolId, meta] of this.meta) {
              if (meta.dex !== dex) continue;
              if (meta.tokens.includes(a) && meta.tokens.includes(b)) this.hotPools.set(poolId, usd);
            }
          }
        } catch {
          // A missing pending body is normal on public RPCs.
        }
      }
    } finally {
      this.drainingPending = false;
    }
  }

  private observePersistence(key: string, block: number, active: boolean): number {
    if (!active) {
      this.persistence.delete(key);
      return 0;
    }
    const previous = this.persistence.get(key);
    const count = previous && previous.block === block - 1 ? previous.count + 1 : 1;
    this.persistence.set(key, { block, count });
    return count;
  }

  private async resolvePending(head: number): Promise<void> {
    const ready = this.pending.filter((item) => head >= item.block + 1);
    this.pending = this.pending.filter((item) => head < item.block + 1);
    const byBlock = new Map<number, Pending[]>();
    for (const item of ready) {
      const list = byBlock.get(item.block) ?? [];
      list.push(item);
      byBlock.set(item.block, list);
    }
    for (const [block, items] of byBlock) {
      const poolIds = Array.from(new Set(items.flatMap((item) => Array.from(item.fingerprints.keys()))));
      let next: Map<string, string> | null = null;
      try {
        next = await this.readFingerprints(poolIds, block + 1);
      } catch (error) {
        logger.warn(`Next-block state read failed for ${block + 1}: ${error instanceof Error ? error.message : String(error)}`);
      }
      for (const item of items) {
        item.record.poolStateChangedNextBlock = compareFingerprints(item.fingerprints, next);
        if (item.recheck && item.record.backrun) {
          item.record.backrun.closedNextBlock = await this.gapClosedNext(item.recheck, block + 1);
        }
        await this.append(item.record);
      }
    }
  }

  private async gapClosedNext(recheck: { route: Route; size: bigint; gapUsd: number }, blockTag: number): Promise<boolean> {
    const job = this.makeJob(recheck.route, recheck.size, 'backrun', 0);
    try {
      await this.quoteAll([job], blockTag);
    } catch (error) {
      logger.warn(`Backrun recheck failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (!this.jobOk(job)) return gapClosed(recheck.gapUsd, null);
    const price = this.prices.get(recheck.route.startToken) ?? 0;
    const decimals = TOKEN_BY_ADDRESS.get(recheck.route.startToken)?.decimals ?? 18;
    const nextGap = price > 0 ? rawToUsd(job.amounts[job.amounts.length - 1] - recheck.size, decimals, price) : null;
    return gapClosed(recheck.gapUsd, nextGap);
  }

  private async readFingerprints(poolIds: string[], blockTag: number): Promise<Map<string, string>> {
    const plans: { poolId: string; calls: { target: string; data: string }[]; fold: (rows: { success: boolean; returnData: string }[]) => string | null }[] = [];
    for (const poolId of poolIds) {
      const plan = fingerprintPlan(this.meta.get(poolId));
      if (plan) plans.push({ poolId, ...plan });
    }
    const calls = plans.flatMap((plan) => plan.calls);
    const rows = await multicall(this.provider, calls, blockTag);
    const fingerprints = new Map<string, string>();
    let cursor = 0;
    for (const plan of plans) {
      const slice = rows.slice(cursor, cursor + plan.calls.length);
      cursor += plan.calls.length;
      const value = plan.fold(slice);
      if (value !== null) fingerprints.set(plan.poolId, value);
    }
    return fingerprints;
  }

  private async append(record: OpportunityRecord): Promise<void> {
    const line = JSON.stringify(record) + '\n';
    this.writing = this.writing.then(async () => {
      await mkdir(dirname(this.env.logPath), { recursive: true });
      await appendFile(this.env.logPath, line);
      this.candidatesLogged += 1;
    });
    await this.writing;
  }
}

function compareFingerprints(before: Map<string, string>, after: Map<string, string> | null): boolean | null {
  if (!after) return null;
  let comparable = false;
  let changed = false;
  for (const [poolId, previous] of before) {
    const current = after.get(poolId);
    if (current === undefined) continue;
    comparable = true;
    if (current !== previous) changed = true;
  }
  return comparable ? changed : null;
}

function fingerprintPlan(meta: PoolMeta | undefined): {
  calls: { target: string; data: string }[];
  fold: (rows: { success: boolean; returnData: string }[]) => string | null;
} | null {
  if (!meta) return null;
  if ((meta.dex === 'quickswap' || meta.dex === 'sushiswap') && meta.pair) {
    return {
      calls: [{ target: meta.pair, data: pairIface.encodeFunctionData('getReserves') }],
      fold: (rows) => {
        if (!rows[0]?.success) return null;
        const decoded = pairIface.decodeFunctionResult('getReserves', rows[0].returnData);
        const [token0, token1] = [...meta.tokens].sort();
        return `${token0}=${decoded[0].toString()};${token1}=${decoded[1].toString()}`;
      }
    };
  }
  if (meta.dex === 'uniswap_v3' && meta.pair) {
    return {
      calls: meta.tokens.map((token) => ({
        target: checksum(token),
        data: erc20Iface.encodeFunctionData('balanceOf', [meta.pair])
      })),
      fold: (rows) => labeledAmounts(meta.tokens, rows, erc20Iface, 'balanceOf')
    };
  }
  if (meta.dex === 'curve' && meta.curveAddress) {
    return {
      calls: meta.tokens.map((_, index) => ({
        target: meta.curveAddress as string,
        data: curveBalIface.encodeFunctionData('balances', [index])
      })),
      fold: (rows) => labeledAmounts(meta.tokens, rows, curveBalIface, 'balances')
    };
  }
  if (meta.dex === 'balancer' && meta.balancerPoolId) {
    return {
      calls: [{
        target: ADDRESSES.balancerVault,
        data: vaultIface.encodeFunctionData('getPoolTokens', [meta.balancerPoolId])
      }],
      fold: (rows) => {
        if (!rows[0]?.success) return null;
        const decoded = vaultIface.decodeFunctionResult('getPoolTokens', rows[0].returnData);
        return (decoded[1] as bigint[]).map((value, index) => `${meta.tokens[index] ?? index}=${value.toString()}`).join(';');
      }
    };
  }
  return null;
}

function dedupeRoutes(routes: Route[]): Route[] {
  const seen = new Set<string>();
  const out: Route[] = [];
  for (const route of routes) {
    if (seen.has(route.id)) continue;
    seen.add(route.id);
    out.push(route);
  }
  return out;
}

function labeledAmounts(
  tokens: string[],
  rows: { success: boolean; returnData: string }[],
  iface: ethers.Interface,
  fn: string
): string | null {
  if (rows.some((row) => !row.success)) return null;
  return rows.map((row, index) => {
    const amount = iface.decodeFunctionResult(fn, row.returnData)[0] as bigint;
    return `${tokens[index] ?? index}=${amount.toString()}`;
  }).join(';');
}

function encodeHopQuote(meta: PoolMeta | undefined, tokenIn: string, tokenOut: string, amountIn: bigint): EncodedCall | null {
  if (!meta || amountIn <= 0n) return null;
  const inAddress = checksum(tokenIn);
  const outAddress = checksum(tokenOut);
  if (meta.dex === 'quickswap' || meta.dex === 'sushiswap') {
    if (!meta.router) return null;
    return {
      target: meta.router,
      data: v2RouterIface.encodeFunctionData('getAmountsOut', [amountIn, [inAddress, outAddress]]),
      decode: (returnData) => {
        const amounts = v2RouterIface.decodeFunctionResult('getAmountsOut', returnData)[0] as bigint[];
        return amounts[amounts.length - 1];
      }
    };
  }
  if (meta.dex === 'uniswap_v3' && meta.fee !== undefined) {
    return {
      target: ADDRESSES.uniswapV3QuoterV2,
      data: v3QuoterIface.encodeFunctionData('quoteExactInputSingle', [{
        tokenIn: inAddress,
        tokenOut: outAddress,
        amountIn,
        fee: meta.fee,
        sqrtPriceLimitX96: 0
      }]),
      decode: (returnData) => v3QuoterIface.decodeFunctionResult('quoteExactInputSingle', returnData)[0] as bigint
    };
  }
  if (meta.dex === 'curve' && meta.curveAddress) {
    const i = meta.tokenIndex[tokenIn.toLowerCase()];
    const j = meta.tokenIndex[tokenOut.toLowerCase()];
    if (i === undefined || j === undefined) return null;
    const iface = meta.curveIndexType === 'uint256' ? curveUintIface : curveIntIface;
    return {
      target: meta.curveAddress,
      data: iface.encodeFunctionData('get_dy', [i, j, amountIn]),
      decode: (returnData) => iface.decodeFunctionResult('get_dy', returnData)[0] as bigint
    };
  }
  if (meta.dex === 'balancer' && meta.balancerPoolId) {
    return {
      target: ADDRESSES.balancerVault,
      data: vaultIface.encodeFunctionData('queryBatchSwap', [
        0,
        [{ poolId: meta.balancerPoolId, assetInIndex: 0, assetOutIndex: 1, amount: amountIn, userData: '0x' }],
        [inAddress, outAddress],
        { sender: QUOTE_SENDER, fromInternalBalance: false, recipient: QUOTE_SENDER, toInternalBalance: false }
      ]),
      decode: (returnData) => {
        const deltas = vaultIface.decodeFunctionResult('queryBatchSwap', returnData)[0] as bigint[];
        const out = deltas[1];
        if (out >= 0n) throw new Error('balancer quote did not pay the output token');
        return -out;
      }
    };
  }
  return null;
}

function quotedHop(meta: PoolMeta | undefined, hop: Route['hops'][number], amountIn: bigint, amountOut: bigint): SimulatedHop {
  return {
    dex: hop.dex,
    pool: hop.poolId,
    tokenIn: checksum(hop.tokenIn),
    tokenOut: checksum(hop.tokenOut),
    amountIn,
    amountOut,
    router: meta?.router,
    fee: meta?.fee,
    curveAddress: meta?.curveAddress,
    curveI: meta?.tokenIndex[hop.tokenIn.toLowerCase()],
    curveJ: meta?.tokenIndex[hop.tokenOut.toLowerCase()],
    curveIndexType: meta?.curveIndexType,
    balancerPoolId: meta?.balancerPoolId
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
