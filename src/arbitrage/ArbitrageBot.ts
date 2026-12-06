import { ethers } from 'ethers';
import { EventEmitter } from 'events';
import { config } from '../config/Config';
import { RuntimeEnv, assertCanBroadcast } from '../config/env';
import { logger } from '../utils/Logger';
import { broadcastRoute } from './broadcast';
import { OpportunityScanner, SimulatedOpportunity, makeProvider } from '../measure/scanner';

/**
 * Measurement-first arbitrage bot.
 * Dry-run is the default: it quotes and simulates, and it does not sign or broadcast.
 * The block loop, multi-size quotes, and best-path selection follow the useful parts
 * of ArbitrageBot_1.ts. Live sending is a separate, explicit path.
 */
export class ArbitrageBot extends EventEmitter {
  private readonly provider: ethers.JsonRpcProvider;
  private readonly scanner: OpportunityScanner;
  private readonly wallet?: ethers.Wallet;

  constructor(private readonly env: RuntimeEnv) {
    super();
    this.provider = makeProvider(env.rpcUrl);
    if (env.live && env.privateKey) {
      assertCanBroadcast(env);
      this.wallet = new ethers.Wallet(env.privateKey, this.provider);
    }
    this.scanner = new OpportunityScanner(env, this.provider, (opportunity) => this.onSimulated(opportunity));
  }

  public async start(): Promise<void> {
    logger.info(this.env.dryRun
      ? 'ArbitrageBot starting in dry-run. No transactions will be broadcast.'
      : 'ArbitrageBot starting in LIVE mode. Profitable simulations can be broadcast.');
    await this.scanner.start();
    this.emit('started');
  }

  public async stop(): Promise<void> {
    await this.scanner.stop();
    this.emit('stopped');
    logger.info('ArbitrageBot stopped');
  }

  public getStatistics(): ReturnType<OpportunityScanner['getStatistics']> {
    return this.scanner.getStatistics();
  }

  private async onSimulated(opportunity: SimulatedOpportunity): Promise<void> {
    if (!this.env.live || !this.wallet) return;
    assertCanBroadcast(this.env);
    const net = opportunity.record.netProfit.usd ?? 0;
    if (net < config.MIN_PROFIT_USD) return;
    try {
      const hash = await broadcastRoute({
        env: this.env,
        signer: this.wallet,
        token: opportunity.startToken,
        amountIn: opportunity.amountIn,
        quotedOut: opportunity.quotedOut,
        premiumBps: opportunity.premiumBps,
        slippageBps: config.SLIPPAGE_TOLERANCE,
        hops: opportunity.hops,
        strategyHash: ethers.id(`${opportunity.record.route.id}-${opportunity.record.block}`)
      });
      logger.info(`Broadcast arbitrage transaction ${hash}`);
      this.emit('execution', { strategy: opportunity.record.route, success: true, profit: net, hash });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`Live broadcast failed: ${message}`);
      this.emit('execution', { strategy: opportunity.record.route, success: false, profit: net, error: message });
    }
  }
}
