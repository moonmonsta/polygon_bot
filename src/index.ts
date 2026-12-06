import dotenv from 'dotenv';
import { ArbitrageBot } from './arbitrage/ArbitrageBot';
import { loadRuntimeEnv, rpcHost } from './config/env';
import { logger } from './utils/Logger';
import { formatSummary, summarize } from './measure/summary';
import { OpportunityRecord } from './measure/types';
import { readFile } from 'fs/promises';

dotenv.config();

process.on('unhandledRejection', (reason: unknown) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  logger.error(`Unhandled rejection: ${message}`);
});

async function main(): Promise<void> {
  const env = loadRuntimeEnv();
  logger.info(
    `Mode ${env.dryRun ? 'dry-run' : 'live'} via ${rpcHost(env.rpcUrl)}` +
    `${env.rpcWsUrl ? ` (websocket ${rpcHost(env.rpcWsUrl)})` : ''}`
  );

  const bot = new ArbitrageBot(env);
  const statsTimer = setInterval(() => {
    logger.info(`Statistics: ${JSON.stringify(bot.getStatistics())}`);
  }, 60_000);

  const stop = async (signal: string) => {
    logger.info(`${signal} received, stopping`);
    clearInterval(statsTimer);
    await bot.stop();
    await printSummary(env.logPath);
    process.exit(0);
  };

  process.on('SIGINT', () => { void stop('SIGINT'); });
  process.on('SIGTERM', () => { void stop('SIGTERM'); });

  await bot.start();
  if (env.dryRunSeconds) {
    logger.info(`Dry-run will stop after ${env.dryRunSeconds}s`);
    await sleep(env.dryRunSeconds * 1000);
    clearInterval(statsTimer);
    await bot.stop();
    await printSummary(env.logPath);
  }
}

async function printSummary(logPath: string): Promise<void> {
  try {
    const text = await readFile(logPath, 'utf8');
    const records = text.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as OpportunityRecord);
    logger.info(`Summary\n${formatSummary(summarize(records))}`);
  } catch (error) {
    logger.warn(`No summary written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  logger.error(`Failed to start: ${message}`);
  process.exit(1);
});
