import { OpportunityRecord } from './types';

export interface Summary {
  records: number;
  spanHours: number;
  candidatesPerHour: number;
  opportunities: number;
  opportunitiesPerHour: number;
  netProfitUsd: {
    count: number;
    min: number;
    p25: number;
    p50: number;
    p75: number;
    max: number;
    mean: number;
    positive: number;
    negative: number;
  };
  persistence: {
    opportunities: number;
    meanBlocks: number;
    maxBlocks: number;
  };
  competition: {
    resolved: number;
    changed: number;
    changedShare: number;
    positiveResolved: number;
    positiveChanged: number;
    positiveChangedShare: number;
  };
  bestRoutes: Array<{
    route: string;
    majorOnly: boolean;
    touchesCurveOrBalancer: boolean;
    samples: number;
    bestNetUsd: number;
    meanPersistence: number;
    changedShare: number;
  }>;
  funding: {
    flashPositive: number;
    walletPositive: number;
    walletCovered: number;
    walletBetter: number;
  };
  backrun: {
    events: number;
    closedSameBlock: number;
    closedNextBlock: number;
    stillOpen: number;
    meanGapUsd: number;
    maxGapUsd: number;
  };
}

export function summarize(records: OpportunityRecord[]): Summary {
  const spanMs = records.length < 2
    ? 0
    : Date.parse(records[records.length - 1].timestamp) - Date.parse(records[0].timestamp);
  const spanHours = Math.max(spanMs / 3_600_000, records.length === 0 ? 0 : 1 / 3600);
  const opportunities = records.filter((record) =>
    record.simulationSucceeded && (record.netProfit.usd ?? 0) > 0
  );
  const nets = records
    .map((record) => record.netProfit.usd)
    .filter((value): value is number => value !== null && Number.isFinite(value))
    .sort((a, b) => a - b);
  const grossPositive = records.filter((record) =>
    record.simulationSucceeded && BigInt(record.quotedGrossProfit.raw) > 0n
  );
  const resolved = records.filter((record) => record.poolStateChangedNextBlock !== null);
  const changed = resolved.filter((record) => record.poolStateChangedNextBlock === true);
  const positiveResolved = opportunities.filter((record) => record.poolStateChangedNextBlock !== null);
  const positiveChanged = positiveResolved.filter((record) => record.poolStateChangedNextBlock === true);

  const byRoute = new Map<string, OpportunityRecord[]>();
  for (const record of records) {
    const list = byRoute.get(record.route.id);
    if (list) list.push(record);
    else byRoute.set(record.route.id, [record]);
  }
  const bestRoutes = Array.from(byRoute.entries())
    .map(([id, group]) => {
      const netsForRoute = group
        .map((record) => record.netProfit.usd)
        .filter((value): value is number => value !== null);
      const resolvedGroup = group.filter((record) => record.poolStateChangedNextBlock !== null);
      const changedGroup = resolvedGroup.filter((record) => record.poolStateChangedNextBlock === true);
      const venues = group[0].route.hops.map((hop) => hop.dex).join('/');
      return {
        route: `${group[0].route.tokens.join(' → ')} (${venues})`,
        id,
        majorOnly: group[0].route.majorOnly,
        touchesCurveOrBalancer: group[0].route.touchesCurveOrBalancer,
        samples: group.length,
        bestNetUsd: netsForRoute.length ? Math.max(...netsForRoute) : Number.NEGATIVE_INFINITY,
        meanPersistence: average(group.map((record) => record.blocksPersisted)),
        changedShare: resolvedGroup.length === 0 ? 0 : changedGroup.length / resolvedGroup.length
      };
    })
    .filter((route) => Number.isFinite(route.bestNetUsd))
    .sort((a, b) => b.bestNetUsd - a.bestNetUsd)
    .slice(0, 8)
    .map(({ id: _id, ...rest }) => rest);

  return {
    records: records.length,
    spanHours,
    candidatesPerHour: spanHours === 0 ? 0 : records.length / spanHours,
    opportunities: opportunities.length,
    opportunitiesPerHour: spanHours === 0 ? 0 : opportunities.length / spanHours,
    netProfitUsd: {
      count: nets.length,
      min: nets[0] ?? 0,
      p25: quantile(nets, 0.25),
      p50: quantile(nets, 0.5),
      p75: quantile(nets, 0.75),
      max: nets[nets.length - 1] ?? 0,
      mean: average(nets),
      positive: nets.filter((value) => value > 0).length,
      negative: nets.filter((value) => value <= 0).length
    },
    persistence: {
      opportunities: grossPositive.length,
      meanBlocks: average(grossPositive.map((record) => record.blocksPersisted)),
      maxBlocks: grossPositive.reduce((max, record) => Math.max(max, record.blocksPersisted), 0)
    },
    competition: {
      resolved: resolved.length,
      changed: changed.length,
      changedShare: resolved.length === 0 ? 0 : changed.length / resolved.length,
      positiveResolved: positiveResolved.length,
      positiveChanged: positiveChanged.length,
      positiveChangedShare: positiveResolved.length === 0 ? 0 : positiveChanged.length / positiveResolved.length
    },
    bestRoutes,
    funding: fundingStats(records),
    backrun: backrunStats(records)
  };
}

export function formatSummary(summary: Summary): string {
  const usd = (value: number) => `$${value.toFixed(4)}`;
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const lines = [
    `Candidates: ${summary.records} over ${summary.spanHours.toFixed(3)} h (${summary.candidatesPerHour.toFixed(1)} / hour)`,
    `Net-positive simulations: ${summary.opportunities} (${summary.opportunitiesPerHour.toFixed(2)} / hour)`,
    `Net profit USD: n=${summary.netProfitUsd.count} min=${usd(summary.netProfitUsd.min)} p25=${usd(summary.netProfitUsd.p25)} p50=${usd(summary.netProfitUsd.p50)} p75=${usd(summary.netProfitUsd.p75)} max=${usd(summary.netProfitUsd.max)} mean=${usd(summary.netProfitUsd.mean)}`,
    `Net profit sign: ${summary.netProfitUsd.positive} positive, ${summary.netProfitUsd.negative} non-positive`,
    `Persistence (gross > 0): n=${summary.persistence.opportunities} mean=${summary.persistence.meanBlocks.toFixed(2)} blocks max=${summary.persistence.maxBlocks}`,
    `Competition proxy (pool state changed next block): ${summary.competition.changed}/${summary.competition.resolved} resolved (${pct(summary.competition.changedShare)}); among net-positive ${summary.competition.positiveChanged}/${summary.competition.positiveResolved} (${pct(summary.competition.positiveChangedShare)})`,
    `Funding at optimal size: flash net-positive ${summary.funding.flashPositive}, wallet net-positive ${summary.funding.walletPositive} (${summary.funding.walletCovered} covered, ${summary.funding.walletBetter} wallet better than flash)`,
    `Backruns: ${summary.backrun.events}, closed same block ${summary.backrun.closedSameBlock}, closed next block ${summary.backrun.closedNextBlock}, still open ${summary.backrun.stillOpen}, mean gap ${usd(summary.backrun.meanGapUsd)}, max gap ${usd(summary.backrun.maxGapUsd)}`,
    'Best routes by best net USD:'
  ];
  if (summary.bestRoutes.length === 0) {
    lines.push('  (none)');
  } else {
    for (const route of summary.bestRoutes) {
      const tag = route.majorOnly ? 'major' : 'long-tail';
      const venue = route.touchesCurveOrBalancer ? ' curve/balancer' : '';
      lines.push(
        `  ${usd(route.bestNetUsd)}  ${route.route}  [${tag}${venue}]  samples=${route.samples}  persist=${route.meanPersistence.toFixed(2)}  taken=${pct(route.changedShare)}`
      );
    }
  }
  return lines.join('\n');
}

function fundingStats(records: OpportunityRecord[]): Summary['funding'] {
  let flashPositive = 0;
  let walletPositive = 0;
  let walletCovered = 0;
  let walletBetter = 0;
  for (const record of records) {
    const flash = record.funding?.flash.netUsd ?? (record.funding ? null : record.netProfit.usd);
    const wallet = record.funding?.wallet;
    if ((flash ?? 0) > 0) flashPositive += 1;
    if (wallet?.covered) {
      walletCovered += 1;
      if ((wallet.netUsd ?? 0) > 0) walletPositive += 1;
      if (wallet.netUsd !== null && flash !== null && wallet.netUsd > flash) walletBetter += 1;
    }
  }
  return { flashPositive, walletPositive, walletCovered, walletBetter };
}

function backrunStats(records: OpportunityRecord[]): Summary['backrun'] {
  const events = records.filter((record) => record.trigger === 'backrun' && record.backrun);
  const gaps = events
    .map((record) => record.backrun?.postSwapGapUsd)
    .filter((value): value is number => value !== null && value !== undefined && Number.isFinite(value));
  return {
    events: events.length,
    closedSameBlock: events.filter((record) => record.backrun?.closedSameBlock === true).length,
    closedNextBlock: events.filter((record) => record.backrun?.closedNextBlock === true).length,
    stillOpen: events.filter((record) => record.backrun?.closedSameBlock === false && record.backrun?.closedNextBlock === false).length,
    meanGapUsd: average(gaps),
    maxGapUsd: gaps.reduce((max, value) => Math.max(max, value), 0)
  };
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const index = (sorted.length - 1) * q;
  const low = Math.floor(index);
  const high = Math.ceil(index);
  if (low === high) return sorted[low];
  return sorted[low] * (high - index) + sorted[high] * (index - low);
}

function average(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
