"use client";

// The bar of the Memory tab and of its Edit dialog: what uses the memory, a
// scale below, and the marks or handles of a VM's memory range on top. The
// colours are --memory-* in globals.css.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { memoryScale } from "@/lib/memory-scale";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export type MemoryKind = "xen" | "dom0" | "vm";

export const KIND_COLOR: Record<MemoryKind, string> = {
  xen: "bg-[var(--memory-xen)]",
  dom0: "bg-[var(--memory-dom0)]",
  vm: "bg-[var(--memory-vm)]",
};

export interface BarSegment {
  key: string;
  kind: MemoryKind;
  bytes: number;
  /** Written inside where it fits. */
  caption?: string;
  /** The tooltip: a name, then a line each. */
  tip: [string, ...string[]];
}

/** A caption's width: 12 px semibold with its padding, rather too much than cut off. */
const captionWidth = (text: string) => text.length * 7.2 + 14;

/** The element's width, kept up to date. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el); // reports the first size right away
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

export function MemoryBar({
  total,
  segments,
  label,
  children,
}: {
  total: number;
  segments: BarSegment[];
  /** What the bar says, for a screen reader. */
  label: string;
  /** Marks and handles, placed over the bar (left in percent). */
  children?: ReactNode;
}) {
  const [ref, width] = useWidth();
  const px = (bytes: number) => (Math.max(0, bytes) / total) * width;
  const single = segments.length === 1 ? segments[0] : undefined;
  // One segment too narrow for its caption: beside it, the rest is free.
  const beside = single?.caption && width > 0 && px(single.bytes) < captionWidth(single.caption) ? single.caption : undefined;
  return (
    <div ref={ref}>
      <div className="relative">
        <div role="img" aria-label={label} className="flex h-7 overflow-hidden rounded-[7px] bg-[var(--memory-free)]">
          {segments
            .filter((s) => s.bytes > 0)
            .map((s) => {
              const w = px(s.bytes);
              // The gap is part of the segment, so that many of them do not push
              // the rest off the scale. A sliver keeps its colour instead.
              const gap = segments.length < 2 || w < 3 ? 0 : w < 7 ? 1 : 2;
              return (
                <Tooltip key={s.key}>
                  <TooltipTrigger asChild>
                    <div
                      className={`h-full shrink-0 overflow-hidden whitespace-nowrap pl-[7px] text-xs font-semibold leading-7 text-[var(--memory-on-vm)] ${KIND_COLOR[s.kind]}`}
                      style={{ width: `${(s.bytes / total) * 100}%`, paddingLeft: w < 20 ? 0 : undefined, boxShadow: gap ? `inset -${gap}px 0 0 var(--card)` : undefined }}
                    >
                      {s.caption && w >= captionWidth(s.caption) ? s.caption : null}
                    </div>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p className="font-medium">{s.tip[0]}</p>
                    {s.tip.slice(1).map((line) => (
                      <p key={line} className="tabular-nums opacity-80">
                        {line}
                      </p>
                    ))}
                  </TooltipContent>
                </Tooltip>
              );
            })}
        </div>
        {beside && single && (
          <span className="pointer-events-none absolute top-0 whitespace-nowrap pl-2 text-xs font-semibold leading-7" style={{ left: `${(single.bytes / total) * 100}%` }}>
            {beside}
          </span>
        )}
        {children}
      </div>
      <Scale total={total} width={width} />
    </div>
  );
}

/** The scale: a tick and an amount, a short tick between two of them. */
function Scale({ total, width }: { total: number; width: number }) {
  return (
    <div className="relative mt-[3px] h-[26px] text-[11.5px] leading-4 text-muted-foreground" aria-hidden>
      {memoryScale(total, width).map((t) => {
        const x = t.at * width;
        return (
          <div key={t.at}>
            <span
              className={`absolute top-0 w-px ${t.label === null ? "h-1 bg-zinc-300 dark:bg-zinc-700" : "h-[7px] bg-zinc-400 dark:bg-zinc-500"}`}
              style={{ left: Math.min(x, width - 1) }}
            />
            {t.label !== null && <ScaleLabel x={x} width={width} text={t.label} />}
          </div>
        );
      })}
    </div>
  );
}

/** Centred under its tick, moved in at the two ends. */
function ScaleLabel({ x, width, text }: { x: number; width: number; text: string }) {
  const half = text.length * 3.1;
  const side = x < half ? "0" : x > width - half ? "-100%" : "-50%";
  return (
    <span
      className="absolute top-2 whitespace-nowrap tabular-nums"
      style={{ left: side === "0" ? 0 : side === "-100%" ? width : x, transform: side === "0" ? undefined : `translateX(${side})` }}
    >
      {text}
    </span>
  );
}

/** A line over the bar at the least or the most a VM may have. */
export function RangeMark({ at, tip }: { at: string; tip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* Wider than the line, to be hit with the mouse. */}
        <span className="absolute inset-y-0 flex w-3 -translate-x-1/2 justify-center" style={{ left: at }}>
          <span className="h-full w-[2px] bg-foreground shadow-[0_0_0_2px_var(--card)]" />
        </span>
      </TooltipTrigger>
      <TooltipContent className="tabular-nums">{tip}</TooltipContent>
    </Tooltip>
  );
}

/** The same line beside the figure it stands for. */
export const RangeMarkKey = () => <span aria-hidden className="inline-block h-3 w-[2px] shrink-0 rounded-full bg-foreground" />;

/**
 * What one drags in the Edit dialog. The straight side is at the amount: the
 * minimum's handle is left of it, the maximum's right, so that both can be
 * held when they are at the same amount.
 */
export function RangeHandle({ kind, active, small }: { kind: "min" | "max"; active?: boolean; small?: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex items-center justify-center gap-[2px] ${kind === "min" ? "rounded-l-[5px]" : "rounded-r-[5px]"} ${small ? "h-4 w-2.5" : "h-full w-3 shadow-[0_0_0_2px_var(--background)]"} ${
        active ? "bg-primary text-primary-foreground" : "bg-foreground text-background group-hover:bg-primary group-hover:text-primary-foreground"
      }`}
    >
      <span className={`w-px bg-current opacity-60 ${small ? "h-1.5" : "h-3"}`} />
      <span className={`w-px bg-current opacity-60 ${small ? "h-1.5" : "h-3"}`} />
    </span>
  );
}
