// src/types/DEXTypes.ts

export enum DEXType {
  STANDARD_AMM = 'standard_amm',
  UNISWAP_V3 = 'uniswap_v3'
}

export interface DEXConfig {
  name: string;
  type: DEXType;
  router: string;
  quoter?: string;
  factory?: string;
}

export interface DEXQuote {
  dex: string;
  path: string[];
  amountIn: bigint;
  amountOut: bigint;
  gasEstimate: bigint;
}

export interface ExecuteSwapOptions {
  slippageTolerance: number;
  deadline: number;
  recipient?: string;
  gasLimit?: number;
  gasPriceGwei?: number;
}

export interface PathFindingOptions {
  maxHops: number;
  maxPaths: number;
  prioritizeByLiquidity: boolean;
  timeout: number;
}
