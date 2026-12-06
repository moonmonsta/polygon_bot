import { ethers } from 'ethers';
import { ADDRESSES } from './catalog';

const MULTICALL_ABI = [
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])'
];

export async function multicall(
  provider: ethers.Provider,
  calls: { target: string; data: string }[],
  blockTag?: number
): Promise<{ success: boolean; returnData: string }[]> {
  if (calls.length === 0) return [];
  const contract = new ethers.Contract(ADDRESSES.multicall3, MULTICALL_ABI, provider);
  const overrides = blockTag === undefined ? {} : { blockTag };
  const results: { success: boolean; returnData: string }[] = [];

  for (let offset = 0; offset < calls.length; offset += 60) {
    const slice = calls.slice(offset, offset + 60).map((call) => ({
      target: call.target,
      allowFailure: true,
      callData: call.data
    }));
    const part = await withRetry(() => contract.aggregate3.staticCall(slice, overrides));
    for (const row of part) {
      results.push({ success: Boolean(row.success), returnData: row.returnData });
    }
  }
  return results;
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return fn();
  }
}
