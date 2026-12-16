/**
 * Shared axis helpers for the Recharts time-series charts (Dashboard, Statistics).
 */

/**
 * Which time labels to print on the X axis. Recharts' default drops labels that would
 * overlap wherever it happens to, so 12 half-hour points read 22:53 … 03:22, 04:23 with
 * one missing. Instead pick every n-th point counted back from the newest, so the
 * spacing is even and the latest point (now) always has its label.
 */
export const evenTimeTicks = <T extends { time: string }>(data: T[], maxTicks = 7): string[] => {
  if (data.length === 0) return [];
  const step = Math.max(1, Math.ceil(data.length / maxTicks));
  const ticks: string[] = [];
  for (let i = data.length - 1; i >= 0; i -= step) ticks.unshift(data[i].time);
  return ticks;
};

/** Y-axis numbers in Mbps (the chart title carries the unit): 0.35, 12, 1.2k. */
export const mbpsAxisTick = (value: number): string =>
  value >= 1000 ? `${Number((value / 1000).toFixed(1))}k` : String(Number(value.toFixed(2)));
