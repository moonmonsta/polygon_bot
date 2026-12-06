import { ethers, network } from 'hardhat';
import { mkdirSync, writeFileSync } from 'fs';

/**
 * Deploy ArbitrageCore on a Hardhat fork of Polygon and estimateGas
 * for one multi-dex call. Wallet-funding gas is executeOwned.
 * Flash gas is that plus a no-swap Aave flashLoanSimple.
 */

const USDC = '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174';
const WETH = '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619';
const WMATIC = '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270';
const MAI = '0xa3Fa99A148fA48D14Ed51d610c367C61876997F1';
const QS = '0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff';
const SUSHI = '0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506';
const V3 = '0xE592427A0AEce92De3Edee1F18E0157C05861564';
const BALANCER = '0xBA12222222228d8Ba445958a75a0704d566BF2C8';
const AAVE_PROVIDER = '0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb';
const AAVE_POOL = '0x794a61358D6845594F94dc1DB02A252b5b4814aD';
const CURVE_MAI = '0x53C38755748745e2dd7D0a136FBCC9fB1A5B83b2';
const BAL_MAI = '0x06df3b2bbb68adc8b0e302443692037ed9f91b42000000000000000000000012';

type Estimable = {
  getFunction(name: string): { estimateGas: (...args: unknown[]) => Promise<bigint> };
};

const ERC20 = [
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address,uint256) returns (bool)'
];

const coder = ethers.AbiCoder.defaultAbiCoder();

function v2(router: string, tokenIn: string, tokenOut: string): string {
  const swapData = coder.encode(['address', 'address[]', 'uint256'], [router, [tokenIn, tokenOut], 1]);
  return coder.encode(['uint8', 'bytes'], [0, swapData]);
}

function curve(i: number, j: number): string {
  const swapData = coder.encode(['address', 'int128', 'int128', 'uint256'], [CURVE_MAI, i, j, 1]);
  return coder.encode(['uint8', 'bytes'], [2, swapData]);
}

function balancer(tokenIn: string, tokenOut: string): string {
  const swapData = coder.encode(['bytes32', 'address', 'address', 'uint256'], [BAL_MAI, tokenIn, tokenOut, 1]);
  return coder.encode(['uint8', 'bytes'], [3, swapData]);
}

function pack(segments: string[]): string {
  return coder.encode(['bytes[]', 'uint256'], [segments, 1]);
}

async function main(): Promise<void> {
  const block = await ethers.provider.getBlockNumber();
  console.log(`Fork block ${block}`);

  // QuickSwap USDC/WETH pair. Measured routes below do not swap this pair.
  const whale = '0x853Ee4b2A13f8a742d64C8F088bE7bA2131f670d';
  const DAI = '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063';
  await network.provider.send('hardhat_setBalance', [whale, '0x3635C9ADC5DEA00000']);
  await network.provider.send('hardhat_impersonateAccount', [whale]);
  const whaleSigner = await ethers.getSigner(whale);
  const usdc = new ethers.Contract(USDC, ERC20, whaleSigner);
  const whaleBal = await usdc.balanceOf(whale) as bigint;
  console.log(`Whale USDC ${whaleBal}`);
  if (whaleBal < 200n * 10n ** 6n) {
    throw new Error('USDC whale does not hold enough to fund the gas measurement.');
  }

  const core = await (await ethers.getContractFactory('ArbitrageCore')).deploy(
    AAVE_PROVIDER,
    QS,
    SUSHI,
    V3,
    BALANCER,
    0,
    ethers.parseUnits('10000', 'gwei')
  );
  await core.waitForDeployment();
  const coreAddress = await core.getAddress();
  await usdc.transfer(coreAddress, 150n * 10n ** 6n);

  const probe = await (await ethers.getContractFactory('FlashOverheadProbe')).deploy(AAVE_PROVIDER);
  await probe.waitForDeployment();
  const probeAddress = await probe.getAddress();
  await usdc.transfer(probeAddress, 1_100n * 10n ** 6n);
  const probeContract = probe as unknown as Estimable;
  const pokeGas = await probeContract.getFunction('poke').estimateGas(USDC, 1_000n * 10n ** 6n);
  const flashOverhead = Math.max(Number(pokeGas) - 21_000, 80_000);
  console.log(`Flash overhead ${flashOverhead} (poke ${pokeGas})`);

  const shapes: Record<string, { data: string; amount: bigint }> = {
    'quickswap,sushiswap': {
      amount: 20n * 10n ** 6n,
      data: pack([v2(QS, USDC, DAI), v2(SUSHI, DAI, USDC)])
    },
    'quickswap,quickswap,quickswap': {
      amount: 20n * 10n ** 6n,
      data: pack([v2(QS, USDC, DAI), v2(QS, DAI, WMATIC), v2(QS, WMATIC, USDC)])
    },
    'curve,balancer': {
      amount: 50n * 10n ** 6n,
      data: pack([curve(1, 0), balancer(MAI, USDC)])
    }
  };

  const measured: Record<string, { owned: number; flash: number }> = {};
  for (const [name, spec] of Object.entries(shapes)) {
    try {
      const coreContract = core as unknown as Estimable;
      const owned = await coreContract.getFunction('executeOwned').estimateGas(spec.amount, spec.data);
      const ownedN = Number(owned);
      measured[name] = { owned: ownedN, flash: ownedN + flashOverhead };
      console.log(`${name} owned ${ownedN} flash ${ownedN + flashOverhead}`);
    } catch (error) {
      console.log(`${name} failed: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
  }

  if (Object.keys(measured).length === 0) {
    throw new Error('Every forked ArbitrageCore estimate reverted.');
  }

  mkdirSync('samples', { recursive: true });
  const out = { source: 'fork', block, flashOverhead, shapes: measured };
  writeFileSync('samples/gas-estimates.json', JSON.stringify(out, null, 2));
  console.log('Wrote samples/gas-estimates.json');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
