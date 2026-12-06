export interface OpportunityRecord {
  timestamp: string;
  block: number;
  route: {
    id: string;
    tokens: string[];
    tokenAddresses: string[];
    hops: Array<{
      dex: string;
      pool: string;
      tokenIn: string;
      tokenOut: string;
      fee?: number;
    }>;
    longTailScore: number;
    majorOnly: boolean;
    touchesCurveOrBalancer: boolean;
  };
  size: { raw: string; decimals: number; symbol: string; usd: number | null };
  quotedGrossProfit: { raw: string; usd: number | null };
  gas: { estimate: string; costWei: string; costUsd: number | null };
  flashLoanPremium: { raw: string; bps: number; usd: number | null };
  netProfit: { raw: string; usd: number | null };
  simulationSucceeded: boolean;
  blocksPersisted: number;
  /** Null when the next block had not been observed yet. */
  poolStateChangedNextBlock: boolean | null;
  failureReason?: string;
  /** Grid plus, when the best point is interior, a golden-section refinement. */
  sizeSearch?: {
    method: 'grid' | 'grid+golden';
    depthUsd: number;
    points: number;
    optimalUsd: number | null;
  };
  funding?: {
    mode: 'flash' | 'wallet' | 'both';
    walletBudgetUsd: number;
    flash: { netUsd: number | null; gasUnits: string; premiumUsd: number | null };
    wallet: { netUsd: number | null; gasUnits: string; covered: boolean };
  };
  trigger?: 'scan' | 'backrun';
  backrun?: {
    pool: string;
    moveUsd: number;
    postSwapGapUsd: number | null;
    closedSameBlock: boolean | null;
    closedNextBlock: boolean | null;
  } | null;
  gasSource?: 'fork' | 'hop-model';
}
