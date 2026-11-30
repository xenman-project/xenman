import type { ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";

/** How the value reads: a state as a badge (on, off, warning), or plain text. */
export type SettingTone = "on" | "off" | "warn" | "text";

const BADGE: Record<Exclude<SettingTone, "text">, string> = {
  on: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  off: "border-border bg-muted text-muted-foreground",
  warn: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
};

/**
 * One setting as a row of a settings card: icon, name, what it is set to, and
 * a chevron. The whole row opens the setting's dialog.
 */
export function SettingRow({
  icon: Icon,
  label,
  value,
  tone = "text",
  onAction,
  disabled,
}: {
  icon: LucideIcon;
  label: string;
  value: ReactNode;
  tone?: SettingTone;
  onAction: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onAction}
      disabled={disabled}
      className="group flex w-full items-center gap-3 rounded-md px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1 font-medium">{label}</span>
      {tone === "text" ? (
        <span className="min-w-0 max-w-[60%] truncate text-right text-muted-foreground">{value}</span>
      ) : (
        <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-xs font-medium ${BADGE[tone]}`}>{value}</span>
      )}
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
    </button>
  );
}
