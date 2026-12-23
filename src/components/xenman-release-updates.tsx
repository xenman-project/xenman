"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CalendarClock, CheckCircle2, ChevronDown, ChevronRight, Download, ExternalLink, GitBranch, RefreshCw, ShieldAlert, XCircle } from "lucide-react";
import { useDates } from "@/context/date-format-context";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { SettingRow } from "@/components/setting-row";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type Channel = "stable" | "beta" | "development";

const CHANNELS: { id: Channel; label: string; text: string }[] = [
  { id: "stable", label: "Stable", text: "Releases recommended for production use." },
  { id: "beta", label: "Beta", text: "Beta releases." },
  { id: "development", label: "Development", text: "All of the above and release candidates, for testing new features early." },
];
const LABEL: Record<Channel, string> = { stable: "Stable", beta: "Beta", development: "Development" };

interface Release {
  tag: string;
  version: string;
  title: string;
  publishedAt: string | null;
  url: string | null;
  size: number | null;
  notes: string;
}

interface RequestResult {
  action: "release-check" | "release-fetch" | null;
  state: "running" | "done" | "failed";
  message: string;
  finishedAt?: string;
}

interface ReleaseState {
  appliance: boolean;
  installed?: string;
  settings?: { channel: Channel; autoCheck: boolean };
  checkedAt?: string | null;
  checkError?: string | null;
  unverified?: string | null;
  newest?: Record<Channel, string | null>;
  available?: Release | null;
  request?: RequestResult | null;
  requestPending?: boolean;
}

/**
 * New XenMan releases from GitHub: the state, polled while the appliance is
 * looking or downloading. `onStaged` runs once a download has finished, so the
 * update card shows the package ready to install.
 */
export function useReleaseUpdates(onStaged: () => void) {
  const [data, setData] = useState<ReleaseState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wasRunning = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/update/release", { cache: "no-store" });
      if (!res.ok) return;
      const next: ReleaseState = await res.json();
      setData(next);
      const running = Boolean(next.requestPending);
      if (wasRunning.current && !running && next.request?.action === "release-fetch" && next.request.state === "done") {
        onStaged();
      }
      wasRunning.current = running;
    } catch {
      // Unreachable while XenMan restarts for an update; the next poll will tell.
    }
  }, [onStaged]);

  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);

  const busy = Boolean(data?.requestPending);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [busy, load]);

  const post = useCallback(
    async (body: Record<string, unknown>) => {
      setError(null);
      const res = await fetch("/api/update/release", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) setError((await res.json().catch(() => ({}))).error ?? "The request failed");
      else {
        wasRunning.current = true;
        setData((d) => (d ? { ...d, requestPending: true } : d));
      }
      load();
    },
    [load],
  );

  const save = useCallback(
    async (changes: Partial<{ channel: Channel; autoCheck: boolean }>) => {
      setError(null);
      const res = await fetch("/api/update/release", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      if (!res.ok) {
        setError((await res.json().catch(() => ({}))).error ?? "Could not save the setting");
        return false;
      }
      await load();
      return true;
    },
    [load],
  );

  return {
    data,
    error,
    busy,
    check: () => post({ action: "check" }),
    download: (tag: string) => post({ action: "download", tag }),
    save,
  };
}

export type ReleaseUpdates = ReturnType<typeof useReleaseUpdates>;

/** Bold and code within a line; a link keeps its text only. */
function Inline({ text }: { text: string }) {
  const parts = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").split(/(\*\*[^*]+\*\*|`[^`]+`)/);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("**") && p.endsWith("**") && p.length > 4 ? (
          <strong key={i} className="font-semibold">{p.slice(2, -2)}</strong>
        ) : p.startsWith("`") && p.endsWith("`") && p.length > 2 ? (
          <code key={i} className="font-mono">{p.slice(1, -1)}</code>
        ) : (
          <span key={i}>{p}</span>
        ),
      )}
    </>
  );
}

/**
 * The few Markdown forms the release notes use -- headings, lists, quotes,
 * bold -- as text elements. No HTML from the notes is ever rendered.
 */
function ReleaseNotes({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (!list.length) return;
    const items = list;
    list = [];
    blocks.push(
      <ul key={`ul${blocks.length}`} className="list-disc space-y-1 pl-5">
        {items.map((t, i) => (
          <li key={i}><Inline text={t} /></li>
        ))}
      </ul>,
    );
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item) { list.push(item[1]); continue; }
    flush();
    if (!line.trim() || /^\|?[\s:|-]+\|?$/.test(line)) continue;
    // Pictures are for the release page.
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(line)) continue;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const quote = /^>\s?(.*)$/.exec(line);
    const key = `b${blocks.length}`;
    if (heading) blocks.push(<p key={key} className="pt-2 font-semibold first:pt-0"><Inline text={heading[1]} /></p>);
    else if (quote) blocks.push(<p key={key} className="text-muted-foreground"><Inline text={quote[1]} /></p>);
    else if (line.startsWith("|")) blocks.push(<p key={key} className="break-all font-mono text-[11px] text-muted-foreground">{line.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()).join("  ")}</p>);
    else blocks.push(<p key={key}><Inline text={line} /></p>);
  }
  flush();
  return <div className="space-y-1.5">{blocks}</div>;
}

function mb(bytes: number | null): string {
  return bytes ? `${Math.round(bytes / 1048576)} MB` : "";
}

/** The new release on offer, the look or download in progress, or what went wrong. */
export function ReleaseOffer({ release, stagedVersion }: { release: ReleaseUpdates; stagedVersion: string | null }) {
  const dates = useDates();
  const [notesOpen, setNotesOpen] = useState(false);
  const { data, busy, error } = release;
  if (!data?.appliance) return null;

  const req = data.request;
  const running = busy && req?.state === "running" ? req : null;
  const progress = running ? /(\d+) of (\d+) MB/.exec(running.message) : null;
  const failed = !busy && req?.state === "failed" ? req : null;
  const available = data.available;

  return (
    <>
      {error && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <p>{error}</p>
        </div>
      )}

      {busy && (
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-sm">
            <RefreshCw className="h-4 w-4 animate-spin" />
            <span>{running ? running.message.replace(/^./, (c) => c.toUpperCase()) : "Starting"}</span>
          </div>
          {running?.action === "release-fetch" && (
            <Progress value={progress ? Math.round((Number(progress[1]) / Math.max(1, Number(progress[2]))) * 100) : undefined} />
          )}
        </div>
      )}

      {failed && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          <div>
            <p className="font-medium">{failed.action === "release-fetch" ? "Download failed" : "Could not reach GitHub"}</p>
            <p className="text-muted-foreground">
              {failed.message.replace(/^could not reach GitHub:\s*/i, "").replace(/^./, (c) => c.toUpperCase())}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              If the appliance reaches the internet through a proxy, set it under Security Updates.
            </p>
          </div>
        </div>
      )}

      {!busy && available && (
        <div className="space-y-3 rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
          <div className="flex items-start gap-2">
            <Download className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <div className="min-w-0 flex-1">
              <p className="font-medium">XenMan {available.version} is available</p>
              <p className="text-xs text-muted-foreground">
                {[available.publishedAt && `Released ${dates.date(available.publishedAt)}`, mb(available.size)]
                  .filter(Boolean)
                  .join(" · ")}
                {" · "}running {data.installed}
              </p>
            </div>
          </div>
          {available.notes && (
            <div>
              <button
                type="button"
                className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                onClick={() => setNotesOpen((o) => !o)}
              >
                {notesOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                Release notes
              </button>
              {notesOpen && (
                <div className="mt-2 max-h-72 overflow-auto rounded-md border bg-background p-3 text-xs">
                  <ReleaseNotes text={available.notes} />
                </div>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {stagedVersion === available.tag ? (
              <p className="text-xs text-muted-foreground">Downloaded, ready to install below.</p>
            ) : stagedVersion ? (
              <p className="text-xs text-muted-foreground">Another package is ready to install. Install or discard it first.</p>
            ) : (
              <Button size="sm" onClick={() => release.download(available.tag)}>
                <Download className="mr-2 h-4 w-4" />
                Download
              </Button>
            )}
            {available.url && (
              <Button size="sm" variant="outline" asChild>
                <a href={available.url} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="mr-2 h-4 w-4" />
                  Release page
                </a>
              </Button>
            )}
          </div>
        </div>
      )}

      {!busy && !available && !failed && data.checkedAt && !data.checkError && data.settings && (
        <div className="flex items-start gap-2 text-sm">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
          <p className="text-muted-foreground">
            {data.settings.channel === "stable" && !data.newest?.stable
              ? "There is no stable release yet."
              : `XenMan is up to date (${data.installed}, ${LABEL[data.settings.channel]} channel).`}
          </p>
        </div>
      )}

      {!busy && !failed && data.unverified && !data.checkError && (
        <div className="flex items-start gap-2 text-xs text-muted-foreground">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600" />
          <p>
            GitHub&apos;s certificate was replaced by one issued by {data.unverified}, probably a firewall that inspects
            HTTPS. Packages are checked against the XenMan signature instead. To have the connection verified, add
            that certificate under Certificate.
          </p>
        </div>
      )}
    </>
  );
}

/** Channel, daily check and Check Now, as rows of the update card, with their dialogs. */
export function ReleaseSettings({ release, disabled }: { release: ReleaseUpdates; disabled?: boolean }) {
  const dates = useDates();
  const [channelDraft, setChannelDraft] = useState<Channel | null>(null);
  const [autoDraft, setAutoDraft] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const { data, busy } = release;
  if (!data?.appliance || !data.settings) return null;
  const settings = data.settings;

  async function save(changes: Partial<{ channel: Channel; autoCheck: boolean }>) {
    setSaving(true);
    const ok = await release.save(changes);
    setSaving(false);
    if (ok) {
      setChannelDraft(null);
      setAutoDraft(null);
    }
  }

  const newest = (c: Channel) => {
    if (!data.checkedAt || data.checkError) return null;
    const v = data.newest?.[c];
    return v ? `Newest: ${v}` : "No release yet";
  };

  return (
    <section>
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Settings</h3>
      <div className="-mx-3 space-y-0.5">
        <SettingRow
          icon={GitBranch}
          label="Update channel"
          value={LABEL[settings.channel]}
          onAction={() => setChannelDraft(settings.channel)}
          disabled={disabled || busy}
        />
        <SettingRow
          icon={CalendarClock}
          label="Check for updates"
          value={settings.autoCheck ? "Daily" : "Off"}
          tone={settings.autoCheck ? "on" : "off"}
          onAction={() => setAutoDraft(settings.autoCheck)}
          disabled={disabled || busy}
        />
        <SettingRow
          icon={RefreshCw}
          label="Last checked"
          value={data.checkedAt ? dates.dateTime(data.checkedAt) : "Never"}
          action="Check Now"
          onAction={release.check}
          disabled={disabled || busy}
        />
      </div>

      <Dialog open={channelDraft !== null} onOpenChange={(open) => !open && setChannelDraft(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <GitBranch className="h-4 w-4" /> Update Channel
            </DialogTitle>
            <DialogDescription>Which XenMan releases this appliance offers to install.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-sm">
            {CHANNELS.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setChannelDraft(c.id)}
                className={`flex w-full items-start gap-3 rounded-md border p-3 text-left transition-colors ${
                  channelDraft === c.id ? "border-primary bg-primary/5" : "hover:bg-muted"
                }`}
              >
                <span
                  className={`mt-0.5 h-4 w-4 shrink-0 rounded-full border ${
                    channelDraft === c.id ? "border-[5px] border-primary" : "border-muted-foreground/40"
                  }`}
                />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{c.label}</span>
                  <span className="block text-xs text-muted-foreground">{c.text}</span>
                </span>
                {newest(c.id) && <span className="shrink-0 text-xs text-muted-foreground">{newest(c.id)}</span>}
              </button>
            ))}
            <p className="text-xs text-muted-foreground">
              Updates are never installed on their own. A newer release is shown here and installed only when you
              select Install.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setChannelDraft(null)}>
              Cancel
            </Button>
            <Button onClick={() => channelDraft && save({ channel: channelDraft })} disabled={saving}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={autoDraft !== null} onOpenChange={(open) => !open && setAutoDraft(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock className="h-4 w-4" /> Check for Updates
            </DialogTitle>
            <DialogDescription>Whether the appliance looks for new XenMan releases on its own.</DialogDescription>
          </DialogHeader>
          <div className="space-y-1 text-sm">
            <div className="flex items-center gap-2">
              <Switch id="release-auto-check" checked={autoDraft === true} onCheckedChange={(v) => setAutoDraft(v)} />
              <Label htmlFor="release-auto-check">Check daily for new releases</Label>
            </div>
            <p className="text-xs text-muted-foreground">
              The appliance asks GitHub once a day, through the proxy if one is set. When this is off, it connects
              only when you select Check Now.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAutoDraft(null)}>
              Cancel
            </Button>
            <Button onClick={() => autoDraft !== null && save({ autoCheck: autoDraft })} disabled={saving}>
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
