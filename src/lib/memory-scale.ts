import { memorySize } from "./xen-memory";

export interface ScaleTick {
  /** Where on the bar, 0 to 1. */
  at: number;
  /** Null for the short tick between two labels. */
  label: string | null;
}

/** So many pixels a label needs at least. */
const LABEL_SPACE = 100;

/**
 * The scale under a memory bar: labels at round amounts (powers of two apart,
 * as XenCenter's grid), as many as have room, and a short tick between them.
 * The end has its label when it reads the same as the next round amount: a
 * host's 1023.6 GiB are "1024 GiB" everywhere else, too.
 */
export function memoryScale(total: number, width: number): ScaleTick[] {
  if (!(total > 0) || !(width > 0)) return [];
  let step = 1024 ** 2;
  while ((step / total) * width < LABEL_SPACE && step < total) step *= 2;
  const ticks: ScaleTick[] = [];
  for (let i = 0; ; i++) {
    const bytes = (i * step) / 2;
    const end = memorySize(bytes, false) === memorySize(total, false);
    if (bytes > total && !end) break;
    ticks.push({ at: Math.min(1, bytes / total), label: i % 2 ? null : memorySize(bytes, false) });
    if (end) break;
  }
  return ticks;
}
