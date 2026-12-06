/**
 * Process environment is the only source for RPCs and keys.
 * Missing values fail closed. Dry-run is the default.
 */

export type FundingMode = 'flash' | 'wallet' | 'both';

export interface RuntimeEnv {
  rpcUrl: string;
  rpcWsUrl?: string;
  dryRun: boolean;
  live: boolean;
  privateKey?: string;
  arbitrageContract?: string;
  logPath: string;
  dryRunSeconds?: number;
  scanRoutes: number;
  scanSizes: number;
  /** Which net is maximized. Both nets are always logged. */
  funding: FundingMode;
  walletBudgetUsd: number;
  walletAddress?: string;
  gasBookPath: string;
  backrunMinUsd: number;
}

const KEY_RE = /^0x[0-9a-fA-F]{64}$/;

export function loadRuntimeEnv(env: NodeJS.ProcessEnv = process.env): RuntimeEnv {
  const rpcUrl = env.RPC_URL?.trim();
  if (!rpcUrl) {
    throw new Error('RPC_URL is required. Refusing to start without an explicit RPC.');
  }

  const live = env.LIVE === 'true';
  if (live && env.DRY_RUN === 'true') {
    throw new Error('Refusing to start: DRY_RUN=true and LIVE=true are both set.');
  }

  // LIVE=true is the only switch that leaves dry-run. DRY_RUN=false alone does not.
  const dryRun = !live;
  const rpcWsUrl = (env.RPC_WS_URL || env.WS_RPC_URL || '').trim() || undefined;
  const arbitrageContract = (env.ARBITRAGE_CONTRACT || env.FLASH_LOAN_ADDRESS || '').trim() || undefined;
  const logPath = (env.LOG_PATH || 'logs/opportunities.jsonl').trim();
  const scanRoutes = parsePositiveInt(env.SCAN_ROUTES, 6, 'SCAN_ROUTES');
  const scanSizes = parsePositiveInt(env.SCAN_SIZES, 2, 'SCAN_SIZES');
  const dryRunSeconds = env.DRY_RUN_SECONDS?.trim()
    ? parsePositiveInt(env.DRY_RUN_SECONDS, 0, 'DRY_RUN_SECONDS')
    : undefined;

  if (scanRoutes > 20) {
    throw new Error('SCAN_ROUTES must be 20 or fewer.');
  }
  if (scanSizes > 3) {
    throw new Error('SCAN_SIZES must be 3 or fewer.');
  }

  const funding = parseFunding(env.FUNDING);
  const walletBudgetUsd = parseUsd(env.WALLET_BUDGET_USD, 10_000);
  const walletAddress = env.WALLET_ADDRESS?.trim() || undefined;
  const gasBookPath = (env.GAS_BOOK_PATH || 'samples/gas-estimates.json').trim();
  const backrunMinUsd = parseUsd(env.BACKRUN_MIN_USD, 2_000);
  const shared = {
    rpcUrl,
    rpcWsUrl,
    arbitrageContract,
    logPath,
    dryRunSeconds,
    scanRoutes,
    scanSizes,
    funding,
    walletBudgetUsd,
    walletAddress,
    gasBookPath,
    backrunMinUsd
  };

  if (!dryRun) {
    const privateKey = env.PRIVATE_KEY?.trim();
    if (!privateKey) {
      throw new Error('LIVE=true requires PRIVATE_KEY. Refusing to start.');
    }
    if (!KEY_RE.test(privateKey)) {
      throw new Error('PRIVATE_KEY must be a 0x-prefixed 32-byte hex string. Refusing to start.');
    }
    if (!arbitrageContract) {
      throw new Error('LIVE=true requires ARBITRAGE_CONTRACT. Refusing to start.');
    }
    return { ...shared, dryRun: false, live: true, privateKey };
  }

  return { ...shared, dryRun: true, live: false };
}

export function assertCanBroadcast(env: RuntimeEnv): void {
  if (env.dryRun || !env.live) {
    throw new Error('Refusing to broadcast: dry-run is on. Set LIVE=true and PRIVATE_KEY to send a transaction.');
  }
  if (!env.privateKey) {
    throw new Error('Refusing to broadcast: PRIVATE_KEY is missing.');
  }
  if (!env.arbitrageContract) {
    throw new Error('Refusing to broadcast: ARBITRAGE_CONTRACT is missing.');
  }
}

function parseFunding(value: string | undefined): FundingMode {
  const mode = (value || 'both').trim().toLowerCase();
  if (mode === 'flash' || mode === 'wallet' || mode === 'both') return mode;
  throw new Error('FUNDING must be flash, wallet, or both.');
}

function parseUsd(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error('Expected a positive number for a USD setting.');
  }
  return parsed;
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unparsed-rpc';
  }
}
