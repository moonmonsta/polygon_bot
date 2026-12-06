import { ethers } from 'ethers';
import { minOutWithSlippage } from './profitMath';

const coder = ethers.AbiCoder.defaultAbiCoder();

/**
 * Standard-route bytes for ArbitrageCore._executeStandardRoute.
 * Every hop minimum is taken from the quote. Zero is refused.
 */
export function encodeStandardRoute(
  path: string[],
  hopAmountOuts: bigint[],
  slippageBps: number,
  finalMinOut: bigint
): string {
  if (path.length < 2) throw new Error('path must contain at least two tokens');
  if (hopAmountOuts.length !== path.length - 1) {
    throw new Error('hop quote length does not match the path');
  }
  const hopMins = hopAmountOuts.map((amount) => minOutWithSlippage(amount, slippageBps));
  if (hopMins.some((min) => min <= 0n) || finalMinOut <= 0n) {
    throw new Error('refusing to encode amountOutMin of 0');
  }
  return coder.encode(['address[]', 'uint256[]', 'uint256'], [path, hopMins, finalMinOut]);
}

export interface V2Hop {
  router: string;
  tokenIn: string;
  tokenOut: string;
  quotedOut: bigint;
}

/** One QuickSwap/Sushi hop for _executeMultiDexRoute, dex type 0. */
export function encodeV2Hop(hop: V2Hop, slippageBps: number): string {
  const amountOutMin = minOutWithSlippage(hop.quotedOut, slippageBps);
  if (amountOutMin <= 0n) throw new Error('refusing to encode amountOutMin of 0');
  const swapData = coder.encode(
    ['address', 'address[]', 'uint256'],
    [hop.router, [hop.tokenIn, hop.tokenOut], amountOutMin]
  );
  return coder.encode(['uint8', 'bytes'], [0, swapData]);
}
