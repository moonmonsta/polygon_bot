import { ethers } from 'ethers';
import { RuntimeEnv, assertCanBroadcast } from '../config/env';
import { flashLoanPremium, minOutWithSlippage } from './profitMath';

const coder = ethers.AbiCoder.defaultAbiCoder();

const CORE_ABI = [
  'function executeMultiDexArbitrage(address token, uint256 amount, bytes data, bytes32 strategyHash)'
];

export interface BroadcastHop {
  dex: string;
  tokenIn: string;
  tokenOut: string;
  amountOut: bigint;
  router?: string;
  fee?: number;
  curveAddress?: string;
  curveI?: number;
  curveJ?: number;
  curveIndexType?: 'int128' | 'uint256';
  balancerPoolId?: string;
}

/**
 * Send a multi-dex flash-loan only after the live-mode checks pass.
 * Every hop is encoded with a non-zero amountOutMin from its quote.
 */
export async function broadcastRoute(args: {
  env: RuntimeEnv;
  signer: ethers.Wallet;
  token: string;
  amountIn: bigint;
  quotedOut: bigint;
  premiumBps: number;
  slippageBps: number;
  hops: BroadcastHop[];
  strategyHash: string;
}): Promise<string> {
  assertCanBroadcast(args.env);
  if (args.hops.length === 0) throw new Error('Refusing to broadcast: route has no hops.');
  const repay = args.amountIn + flashLoanPremium(args.amountIn, args.premiumBps);
  const slipped = minOutWithSlippage(args.quotedOut, args.slippageBps);
  if (slipped < repay) {
    throw new Error('Refusing to broadcast: quoted output does not cover the flash-loan repayment.');
  }
  const segments = args.hops.map((hop) => encodeSegment(hop, args.slippageBps));
  const routing = coder.encode(['bytes[]', 'uint256'], [segments, repay]);
  const contract = new ethers.Contract(args.env.arbitrageContract as string, CORE_ABI, args.signer);
  const tx = await contract.executeMultiDexArbitrage(
    args.token,
    args.amountIn,
    routing,
    args.strategyHash
  );
  return tx.hash as string;
}

function encodeSegment(hop: BroadcastHop, slippageBps: number): string {
  const amountOutMin = minOutWithSlippage(hop.amountOut, slippageBps);
  if (amountOutMin <= 0n) throw new Error('Refusing to broadcast a hop with amountOutMin 0.');

  if (hop.dex === 'quickswap' || hop.dex === 'sushiswap') {
    if (!hop.router) throw new Error(`Refusing to broadcast ${hop.dex} without a router.`);
    const swapData = coder.encode(
      ['address', 'address[]', 'uint256'],
      [hop.router, [hop.tokenIn, hop.tokenOut], amountOutMin]
    );
    return coder.encode(['uint8', 'bytes'], [0, swapData]);
  }

  if (hop.dex === 'uniswap_v3') {
    if (hop.fee === undefined) throw new Error('Refusing to broadcast Uniswap V3 without a fee tier.');
    const path = ethers.solidityPacked(
      ['address', 'uint24', 'address'],
      [hop.tokenIn, hop.fee, hop.tokenOut]
    );
    const swapData = coder.encode(['bytes', 'uint256'], [path, amountOutMin]);
    return coder.encode(['uint8', 'bytes'], [1, swapData]);
  }

  if (hop.dex === 'curve') {
    if (!hop.curveAddress || hop.curveI === undefined || hop.curveJ === undefined) {
      throw new Error('Refusing to broadcast Curve without pool indices.');
    }
    if (hop.curveIndexType === 'uint256') {
      throw new Error('Refusing to broadcast a uint256-index Curve pool through the int128 contract ABI.');
    }
    const swapData = coder.encode(
      ['address', 'int128', 'int128', 'uint256'],
      [hop.curveAddress, hop.curveI, hop.curveJ, amountOutMin]
    );
    return coder.encode(['uint8', 'bytes'], [2, swapData]);
  }

  if (hop.dex === 'balancer') {
    if (!hop.balancerPoolId) throw new Error('Refusing to broadcast Balancer without a pool id.');
    const swapData = coder.encode(
      ['bytes32', 'address', 'address', 'uint256'],
      [hop.balancerPoolId, hop.tokenIn, hop.tokenOut, amountOutMin]
    );
    return coder.encode(['uint8', 'bytes'], [3, swapData]);
  }

  throw new Error(`Refusing to broadcast unsupported venue ${hop.dex}.`);
}
