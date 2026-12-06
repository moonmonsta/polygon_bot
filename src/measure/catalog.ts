import { ethers } from 'ethers';

export const checksum = (value: string): string => ethers.getAddress(value.toLowerCase());

export const ADDRESSES = {
  multicall3: checksum('0xcA11bde05977b3631167028862bE2a173976CA11'),
  quickswapFactory: checksum('0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32'),
  quickswapRouter: checksum('0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff'),
  sushiswapFactory: checksum('0xc35DADB65012eC5796536bD9864eD8773aBc74C4'),
  sushiswapRouter: checksum('0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506'),
  uniswapV3Factory: checksum('0x1F98431c8aD98523631AE4a59f267346ea31F984'),
  uniswapV3QuoterV2: checksum('0x61fFE014bA17989E743c5F6cB21bF9697530B21e'),
  aaveV3Pool: checksum('0x794a61358D6845594F94dc1DB02A252b5b4814aD'),
  balancerVault: checksum('0xBA12222222228d8Ba445958a75a0704d566BF2C8')
};

export interface TokenInfo {
  symbol: string;
  address: string;
  decimals: number;
  kind: 'stable' | 'major' | 'longtail';
  flashLoanable: boolean;
  /** Raw sizes, smallest first. Long-tail clips are the smaller ones. */
  sizes: bigint[];
}

const u6 = (whole: bigint) => whole * 10n ** 6n;
const u8 = (whole: bigint) => whole * 10n ** 8n;
const u18 = (whole: bigint) => whole * 10n ** 18n;

export const TOKENS: TokenInfo[] = [
  { symbol: 'USDC', address: checksum('0x2791bca1f2de4661ed88a30c99a7a9449aa84174'), decimals: 6, kind: 'stable', flashLoanable: true, sizes: [u6(200n), u6(2000n)] },
  { symbol: 'USDT', address: checksum('0xc2132d05d31c914a87c6611c10748aeb04b58e8f'), decimals: 6, kind: 'stable', flashLoanable: true, sizes: [u6(200n), u6(2000n)] },
  { symbol: 'DAI', address: checksum('0x8f3cf7ad23cd3cadbd9735aff958023239c6a063'), decimals: 18, kind: 'stable', flashLoanable: true, sizes: [u18(200n), u18(2000n)] },
  { symbol: 'WMATIC', address: checksum('0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270'), decimals: 18, kind: 'major', flashLoanable: true, sizes: [u18(1000n), u18(10000n)] },
  { symbol: 'WETH', address: checksum('0x7ceb23fd6bc0add59e62ac25578270cff1b9f619'), decimals: 18, kind: 'major', flashLoanable: true, sizes: [10n ** 17n, 5n * 10n ** 17n] },
  { symbol: 'WBTC', address: checksum('0x1bfd67037b42cf73acf2047067bd4f2c47d9bfd6'), decimals: 8, kind: 'major', flashLoanable: true, sizes: [u8(1n) / 100n, u8(1n) / 20n] },
  { symbol: 'LINK', address: checksum('0x53e0bca35ec356bd5dddfebbd1fc0fd03fabad39'), decimals: 18, kind: 'major', flashLoanable: true, sizes: [u18(20n), u18(100n)] },
  { symbol: 'AAVE', address: checksum('0xd6df932a45c0f255f85145f286ea0b292b21c90b'), decimals: 18, kind: 'longtail', flashLoanable: true, sizes: [u18(5n), u18(20n)] },
  { symbol: 'GHST', address: checksum('0x385eeac5cb85a38a9a07a70c73e0a3271cfb54a7'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'QUICK', address: checksum('0xb5c064f955d8e7f38fe0460c556a72987494ee17'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'BAL', address: checksum('0x9a71012b13ca4d3d0cdc72a177df3ef03b0e76a3'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'CRV', address: checksum('0x172370d5cd63279efa6d502dab29171933a610af'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'SUSHI', address: checksum('0x0b3f868e0be5597d5db7feb59e1cadbb0fdda50a'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'SAND', address: checksum('0xbbba073c31bf03b8acf7c28ef0738decf3695683'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'GRT', address: checksum('0x5fe2b58c013d7601147dcdd68c143a77499f5531'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'MAI', address: checksum('0xa3fa99a148fa48d14ed51d610c367c61876997f1'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  // Depeg-prone stable. Priced from pools, not assumed to be $1.
  { symbol: 'FRAX', address: checksum('0x45c32fa6df82ead1e2ef74d17b76547edffaff89'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  // Liquid staking tokens with their own pools, newer than the majors.
  { symbol: 'stMATIC', address: checksum('0x3a58a54c066fdc0f2d55fc9c89f0415c92ebf3c4'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] },
  { symbol: 'MaticX', address: checksum('0xfa68fb4628dff1028cfec22b4162fccd0d45efb6'), decimals: 18, kind: 'longtail', flashLoanable: false, sizes: [] }
];

export const TOKEN_BY_ADDRESS = new Map(TOKENS.map((token) => [token.address.toLowerCase(), token]));

export const MAJOR_ADDRESSES = new Set(
  TOKENS.filter((token) => token.kind !== 'longtail').map((token) => token.address.toLowerCase())
);

export const START_TOKENS = TOKENS.filter((token) => token.flashLoanable).map((token) => token.address.toLowerCase());

export interface CurvePoolSpec {
  id: string;
  address: string;
  coins: string[];
  indexType: 'int128' | 'uint256';
  newness: number;
}

export interface BalancerPoolSpec {
  poolId: string;
  tokens: string[];
  newness: number;
}

/** Factory pool with live USDC.e / miMATIC balances. get_dy(int128) was verified. */
export const CURVE_POOLS: CurvePoolSpec[] = [
  {
    id: 'curve-mai-usdc',
    address: checksum('0x53C38755748745e2dd7D0a136FBCC9fB1A5B83b2'),
    coins: [
      checksum('0xa3Fa99A148fA48D14Ed51d610c367C61876997F1'),
      checksum('0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174')
    ],
    indexType: 'int128',
    newness: 0.85
  }
];

/** Verified with Vault.getPoolTokens and queryBatchSwap. */
export const BALANCER_POOLS: BalancerPoolSpec[] = [
  {
    poolId: '0x0297e37f1873d2dab4487aa67cd56b58e2f27875000100000000000000000002',
    tokens: [
      checksum('0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270'),
      checksum('0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'),
      checksum('0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619'),
      checksum('0x9a71012B13CA4d3D0Cdc72A177DF3ef03b0E76A3')
    ],
    newness: 0.2
  },
  {
    poolId: '0x06df3b2bbb68adc8b0e302443692037ed9f91b42000000000000000000000012',
    tokens: [
      checksum('0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'),
      checksum('0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063'),
      checksum('0xa3Fa99A148fA48D14Ed51d610c367C61876997F1'),
      checksum('0xc2132D05D31c914a87C6611C10748AEb04B58e8F')
    ],
    newness: 0.7
  }
];

export const V3_FEES = [500, 3000];

export function symbolFor(address: string): string {
  return TOKEN_BY_ADDRESS.get(address.toLowerCase())?.symbol ?? `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function decimalsFor(address: string): number {
  const token = TOKEN_BY_ADDRESS.get(address.toLowerCase());
  if (!token) throw new Error(`unknown token ${address}`);
  return token.decimals;
}
