import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

/**
 * One setting as a row: its name, what it is set to, and a button that opens
 * its dialog. Used where a card lists several settings (Settings > Security).
 */
export function SettingRow({
  label,
  value,
  action = "Change",
  onAction,
  disabled,
}: {
  label: string;
  value: ReactNode;
  action?: string;
  onAction: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3 text-sm sm:flex-nowrap">
      <span className="w-full font-medium sm:w-44 sm:shrink-0">{label}</span>
      <span className="min-w-0 flex-1 text-muted-foreground">{value}</span>
      <Button size="sm" variant="outline" onClick={onAction} disabled={disabled}>
        {action}
      </Button>
    </div>
  );
}
