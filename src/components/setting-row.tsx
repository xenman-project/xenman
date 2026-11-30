import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

/** How the value reads: a state as a badge (on, off, warning), or plain text. */
export type SettingTone = "on" | "off" | "warn" | "text";

const BADGE: Record<Exclude<SettingTone, "text">, string> = {
  on: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  off: "border-border bg-muted text-muted-foreground",
  warn: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
};

/**
 * One setting as a row of a settings card: icon, name, what it is set to, and
 * a button (Change) that opens the setting's dialog.
 */
export function SettingRow({
  icon: Icon,
  label,
  value,
  tone = "text",
  action = "Change",
  onAction,
  disabled,
}: {
  icon: LucideIcon;
  label: string;
  value: ReactNode;
  tone?: SettingTone;
  action?: string;
  onAction: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center gap-3 px-3 py-2.5 text-sm">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1 font-medium">{label}</span>
      {tone === "text" ? (
        <span className="min-w-0 max-w-[55%] truncate text-right text-muted-foreground">{value}</span>
      ) : (
        <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-xs font-medium ${BADGE[tone]}`}>{value}</span>
      )}
      <Button size="sm" variant="outline" className="w-24 shrink-0" onClick={onAction} disabled={disabled}>
        {action}
      </Button>
    </div>
  );
}
