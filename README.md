# Polygon flash-loan arbitrage bot

Measurement bot for Aave V3 flash-loan routes on Polygon. It watches QuickSwap, SushiSwap, Uniswap V3, a Curve factory pool, and Balancer V2, and it records whether a route would have cleared the flash-loan premium and gas.

Dry-run is the default. The process quotes every hop with `eth_call` and does not sign or broadcast. A transaction is possible only when `LIVE=true`, `PRIVATE_KEY`, and `ARBITRAGE_CONTRACT` are all set.

## Setup

```shell
npm install
cp .env.example .env
```

`RPC_URL` is required. The process exits if it is missing. There is no built-in RPC fallback.

```shell
RPC_URL=https://polygon-bor-rpc.publicnode.com
```

`polygon-rpc.com` currently rejects unauthenticated calls. PublicNode's Polygon endpoint is a working public RPC. Put any private endpoint in `.env` only. `.env` is gitignored.

Optional `RPC_WS_URL` subscribes to new heads. Without it the bot polls `eth_blockNumber`. The same socket is asked for pending transactions. Public Polygon RPCs often do not serve the mempool; the bot then detects large swaps from reserve changes in mined blocks.

## Dry-run

```shell
npm run dry-run
```

The bot quotes a small window of routes for each new block it can finish. Most of that window is long-tail (lower TVL, non-major tokens, Curve and Balancer hops). A slice is always major pairs, so those still show up in the log. If a scan is still running when a newer head arrives, the bot keeps that newest head instead of queueing every skipped block. The competition check still reads the block immediately after the one that was scanned.

Each candidate is appended to `logs/opportunities.jsonl` after the next block, so the competition field is filled in:

- timestamp, block, route, pools, and the size that maximized net (a grid from $20 to $50k, clipped to 25% of the shallowest hop, then a golden-section step inside that bracket)
- quoted gross profit
- gas estimate and cost from one forked `ArbitrageCore` call when `samples/gas-estimates.json` is present (`npm run estimate-gas`)
- flash-loan premium, and the net under both flash-loan funding and wallet funding
- whether the wallet budget covers that clip (`FUNDING=wallet` skips the premium when it does; `FUNDING=both` is the default and keeps both numbers)
- whether the `eth_call` simulation succeeded
- how many consecutive blocks the same route stayed gross-positive
- whether pool reserves or balances changed in the next block

A reserve move of at least `BACKRUN_MIN_USD` (default $2,000), or a pending router swap that large, quotes routes through that pool immediately. The log records the post-swap gap and whether it was already gone at the end of the block or gone on the next block. This is simulation only.

`DRY_RUN_SECONDS=180 npm run dry-run` stops on its own and prints a summary.

### Private submission on Polygon

Not implemented. A searcher who wanted the transaction kept out of the public mempool would submit through one of these, after a separate integration:

- FastLane Atlas, the Polygon MEV auction (searchers bid to backrun a transaction the auction orders)
- bloXroute's private transaction relay
- Merkle's private pool
- Marlin's relay

None of those paths are called by this bot.

```shell
npm run summary
```

The summary reports candidates and net-positive simulations per hour, the net-profit distribution, persistence, the competition proxy, and the best routes.

## Live mode

Leave this off. Sending requires all of:

```shell
LIVE=true
PRIVATE_KEY=0x...
ARBITRAGE_CONTRACT=0x...
```

`DRY_RUN=false` without `LIVE=true` stays in dry-run. `LIVE=true` together with `DRY_RUN=true` refuses to start. The broadcast path encodes a non-zero `amountOutMin` on every hop and will not send a route whose quote does not cover the flash-loan repayment.

## Build and tests

```shell
npm test
npm run compile
```

`npm test` runs the profit-math, route-generation, and broadcast-guard tests, then the Hardhat Lock tests. `npm run compile` is `tsc --noEmit` plus `hardhat compile`.

## What was wrong, and what is still limited

The entrypoint did not typecheck: `ethers` and `ts-node` were not direct dependencies, `OpportunityDetector` used `ethers` without importing it, and `ArbitrageBot` constructed that detector with the service arguments swapped. `index.ts` called `getStatistics()`, which did not exist. `ProfitCalculator.generateOptimalPath` always returned a QuickSwap/Sushi path. Editor backups (`*.ts~`, a vim swap file) were committed. `ArbitrageCore` passed `amountOutMin = 0` on intermediate QuickSwap/Sushi hops, and its flash-loan callback tried to guess multi-dex calldata from `params.length`.

The dry-run loop uses the block subscription, multi-size quotes, and best-path selection from `src/arbitrage/ArbitrageBot_1.ts`. That draft, the stack helpers, and the ethers v5 multicall helper are excluded from `tsc` because they do not typecheck (truncated stack file, ethers v5 APIs). They are not the entrypoint.

Limits that are still real:

- Simulation is hop-by-hop `eth_call` (router `getAmountsOut`, QuoterV2, Curve `get_dy`, Balancer `queryBatchSwap`) plus the Aave premium and a gas model. It is not a deployed `ArbitrageCore` static call unless you set `ARBITRAGE_CONTRACT` and run live. A public RPC cannot impersonate a contract that is not deployed.
- Gas is an estimate (flash-loan overhead plus a per-venue amount), priced with `eth_maxFeePerGas`. It is not `eth_estimateGas` of a full arbitrage transaction.
- The competition flag is "did this pool's reserves or balances change in the next block", not a proof that another searcher took the same route.
- "Newer token" is a score on non-major tokens and on the Curve/Balancer pools we verified. V2 pairs do not expose a creation block cheaply.
- Curve coverage is the miMATIC/USDC.e factory pool. Other recent factory pools revert on `get_dy`. The old Aave aToken atricrypto pool is not scanned. Balancer coverage is two verified V2 pools (WMATIC/USDC/WETH/BAL and USDC/DAI/MAI/USDT). FRAX, stMATIC, and MaticX are in the long-tail set and are included when a spot pool exists.
- `ArbitrageCore` still alternates QuickSwap and Sushi by hop index on the standard route. Live mode uses the multi-dex entrypoint so each hop names its own router and minimum. That path has not been executed on mainnet.
- Uniswap V3 path decoding in the contract still takes the low 20 bytes of the first word. Live V3 hops go through the multi-dex encoder, which passes the path as `bytes`.
