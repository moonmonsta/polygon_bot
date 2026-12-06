import assert from 'node:assert/strict';
import test from 'node:test';
import { ethers } from 'ethers';
import { encodeStandardRoute, encodeV2Hop } from '../src/arbitrage/encodeRoute';
import { assertCanBroadcast, loadRuntimeEnv } from '../src/config/env';

const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const GHST = '0x385eeac5cb85a38a9a07a70c73e0a3271cfb54a7';
const WETH = '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619';
const KEY = `0x${'ab'.repeat(32)}`;

test('standard route encoding carries a non-zero minimum on every hop', () => {
  const encoded = encodeStandardRoute([USDC, GHST, USDC], [500n, 900n], 100, 800n);
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
    ['address[]', 'uint256[]', 'uint256'],
    encoded
  );
  const path = decoded[0] as string[];
  const hopMins = decoded[1] as bigint[];
  const finalMin = decoded[2] as bigint;
  assert.equal(path.length, 3);
  assert.equal(hopMins.length, 2);
  assert.ok(hopMins.every((min) => min > 0n));
  assert.ok(finalMin > 0n);
  assert.throws(() => encodeStandardRoute([USDC, WETH], [0n], 0, 1n), /amountOutMin of 0/);
});

test('a v2 hop encodes the quoted minimum instead of zero', () => {
  const encoded = encodeV2Hop({
    router: '0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff',
    tokenIn: USDC,
    tokenOut: GHST,
    quotedOut: 1_000_000n
  }, 50);
  const decoded = ethers.AbiCoder.defaultAbiCoder().decode(['uint8', 'bytes'], encoded);
  const dexType = decoded[0] as bigint;
  const swapData = decoded[1] as string;
  const hop = ethers.AbiCoder.defaultAbiCoder().decode(['address', 'address[]', 'uint256'], swapData);
  const router = hop[0] as string;
  const path = hop[1] as string[];
  const amountOutMin = hop[2] as bigint;
  assert.equal(Number(dexType), 0);
  assert.equal(router.toLowerCase(), '0xa5e0829caced8ffdd4de3c43696c57f7d7a678ff');
  assert.deepEqual(path.map((item) => item.toLowerCase()), [USDC.toLowerCase(), GHST.toLowerCase()]);
  assert.equal(amountOutMin, 995_000n);
});

test('dry-run is the default and live mode fails closed without a key', () => {
  const dry = loadRuntimeEnv({ RPC_URL: 'https://polygon.example', PRIVATE_KEY: KEY });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.live, false);
  assert.equal(dry.privateKey, undefined);
  assert.throws(() => assertCanBroadcast(dry), /dry-run/);

  assert.throws(() => loadRuntimeEnv({}), /RPC_URL/);
  assert.throws(() => loadRuntimeEnv({ RPC_URL: 'https://polygon.example', LIVE: 'true' }), /PRIVATE_KEY/);
  assert.throws(() => loadRuntimeEnv({
    RPC_URL: 'https://polygon.example',
    LIVE: 'true',
    DRY_RUN: 'true',
    PRIVATE_KEY: KEY,
    ARBITRAGE_CONTRACT: USDC
  }), /both set/);
  const stillDry = loadRuntimeEnv({ RPC_URL: 'https://polygon.example', DRY_RUN: 'false', PRIVATE_KEY: KEY });
  assert.equal(stillDry.dryRun, true);
  assert.equal(stillDry.live, false);
});
