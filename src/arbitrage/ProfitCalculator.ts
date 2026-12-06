import { ethers } from 'ethers';
import { logger } from '../utils/Logger';
import { TokenService } from '../services/TokenService';
import { DEXService } from '../services/DEXService';
import { DEXQuotes, HopLeg, ArbitrageStrategy } from '../types/ArbitrageTypes';
import { TokenPair } from '../types/TokenTypes';
import { config } from '../config/Config';
import { generateOptimalPath, OptimalPath } from './optimalPath';
import { profitPercent } from './profitMath';

export class ProfitCalculator {
  private opportunityCache: Map<string, { timestamp: number; data: ArbitrageStrategy | null }> = new Map();
  private cacheValidityPeriod = 10 * 1000;
  private totalEvaluations = 0;
  private profitableEvaluations = 0;

  constructor(
    private tokenService: TokenService,
    private dexService: DEXService
  ) {
    logger.debug('ProfitCalculator initialized');
  }

  public async evaluateCycles(cycles: string[][], _pairs: TokenPair[]): Promise<DEXQuotes[][]> {
    logger.debug(`Evaluating ${cycles.length} cycles for profit potential`);
    this.totalEvaluations++;

    const batchSize = config.ADAPTIVE_BATCH_SIZE
      ? Math.min(Math.max(10, Math.floor(cycles.length / 20)), 50)
      : 20;
    const profitableCycles: DEXQuotes[][] = [];
    let processedCycles = 0;

    for (let i = 0; i < cycles.length; i += batchSize) {
      if (profitableCycles.length >= config.MAX_PROFITABLE_CYCLES) break;
      const batch = cycles.slice(i, i + batchSize);
      const batchResults = await Promise.all(batch.map((cycle) => this.evaluateCycle(cycle)));
      for (const quotes of batchResults) {
        if (quotes.length > 0 && this.isCycleProfitable(quotes)) profitableCycles.push(quotes);
      }
      processedCycles += batch.length;
      if (processedCycles % config.PROGRESS_INTERVAL === 0 || processedCycles === cycles.length) {
        logger.info(`Processed ${processedCycles}/${cycles.length} cycles (${profitableCycles.length} profitable)`);
      }
    }

    if (profitableCycles.length > 0) this.profitableEvaluations++;
    logger.info(`Found ${profitableCycles.length} profitable arbitrage opportunities`);
    return profitableCycles;
  }

  private async evaluateCycle(cycle: string[]): Promise<DEXQuotes[]> {
    try {
      for (const amountIn of config.TEST_AMOUNTS) {
        let currentAmount = amountIn;
        const hops: HopLeg[] = [];
        let broken = false;
        for (let i = 0; i < cycle.length - 1; i++) {
          const from = cycle[i];
          const to = cycle[i + 1];
          const quote = await this.dexService.getBestQuote(from, to, currentAmount);
          if (!quote || quote.amountOut <= 0n) {
            broken = true;
            break;
          }
          hops.push({
            dex: quote.dex,
            pool: quote.dex,
            tokenIn: from,
            tokenOut: to,
            amountIn: currentAmount,
            amountOut: quote.amountOut
          });
          currentAmount = quote.amountOut;
        }
        if (broken || hops.length !== cycle.length - 1) continue;
        const finalAmount = hops[hops.length - 1].amountOut;
        if (finalAmount <= amountIn) continue;
        const base = this.tokenService.getTokenByAddress(hops[0].tokenIn) ?? {
          symbol: hops[0].tokenIn.slice(0, 6),
          address: hops[0].tokenIn,
          decimals: 18
        };
        const other = this.tokenService.getTokenByAddress(hops[0].tokenOut) ?? {
          symbol: hops[0].tokenOut.slice(0, 6),
          address: hops[0].tokenOut,
          decimals: 18
        };
        const cycleQuote: DEXQuotes = {
          pair: hops.map((hop) => hop.tokenOut).join('-'),
          baseToken: base,
          quoteToken: other,
          from: hops[0].tokenIn,
          to: hops[hops.length - 1].tokenOut,
          amountIn,
          amountOut: finalAmount,
          quickswap: { forwardOut: 0n, reverseOut: 0n },
          sushiswap: { forwardOut: 0n, reverseOut: 0n },
          profitPercentage: profitPercent(amountIn, finalAmount),
          entropyFactor: 1,
          hops
        };
        return [cycleQuote];
      }
      return [];
    } catch (error) {
      logger.debug(`Error evaluating cycle: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private isCycleProfitable(quotes: DEXQuotes[]): boolean {
    const profitPercentage = quotes[0]?.profitPercentage;
    if (profitPercentage === undefined) return false;
    return profitPercentage >= config.MIN_PROFIT_PERCENTAGE;
  }

  public findBestOpportunity(opportunities: DEXQuotes[][]): ArbitrageStrategy | null {
    const ranked = opportunities
      .map((group) => group[0])
      .filter((quote): quote is DEXQuotes => Boolean(quote && quote.profitPercentage !== undefined))
      .sort((a, b) => (b.profitPercentage ?? 0) - (a.profitPercentage ?? 0));
    if (ranked.length === 0) return null;
    return this.convertToStrategy(ranked[0]);
  }

  private convertToStrategy(quote: DEXQuotes): ArbitrageStrategy | null {
    const cacheKey = `${quote.pair}-${quote.amountIn.toString()}`;
    const cached = this.opportunityCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < this.cacheValidityPeriod) return cached.data;

    const path = this.generateOptimalPath(quote);
    if (!path.profitable || path.swapPath.length < 2) {
      this.opportunityCache.set(cacheKey, { timestamp: Date.now(), data: null });
      return null;
    }

    const strategy: ArbitrageStrategy = {
      pair: quote.pair,
      baseToken: quote.baseToken,
      quoteToken: quote.quoteToken,
      dex1: path.dex1,
      dex2: path.dex2,
      path1: path.swapPath[0],
      path2: path.swapPath[1],
      amountIn: quote.amountIn,
      flashLoanAmount: path.optimalLoanAmount,
      minAmountOut: path.optimalLoanAmount + path.estimatedProfit / 2n,
      estimatedProfit: path.estimatedProfit,
      profitPercentage: path.profitPercentage,
      profitUsd: 0,
      optimalPathScore: path.longTailScore ?? 0,
      strategyHash: ethers.id(`${quote.pair}-${path.dex1}-${path.dex2}-${path.optimalLoanAmount.toString()}`),
      entropyFactor: quote.entropyFactor
    };
    this.opportunityCache.set(cacheKey, { timestamp: Date.now(), data: strategy });
    return strategy;
  }

  /**
   * Build the swap path from the quoted hops.
   * Venue names and profit come from those quotes, not a fixed QuickSwap/Sushi pair.
   */
  public generateOptimalPath(quote: DEXQuotes): OptimalPath & { longTailScore?: number } {
    const path = generateOptimalPath(quote);
    return { ...path, longTailScore: quote.profitPercentage };
  }

  public getStatistics(): {
    totalEvaluations: number;
    profitableEvaluations: number;
    profitableRate: number;
    cachedStrategies: number;
  } {
    return {
      totalEvaluations: this.totalEvaluations,
      profitableEvaluations: this.profitableEvaluations,
      profitableRate: this.totalEvaluations > 0 ? this.profitableEvaluations / this.totalEvaluations : 0,
      cachedStrategies: this.opportunityCache.size
    };
  }
}
