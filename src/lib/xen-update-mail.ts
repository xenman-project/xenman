// The mail to the administrators once a XenServer update has ended -- finished,
// failed or stopped -- so whoever started it need not keep watching. The mail
// is short: the result, the key facts and how many items need attention. The
// details are in an attached PDF report (lib/pdf.ts): a summary, a table of
// the hosts, the items requiring attention and the log of every step.

import { sendMail, smtpConfigured } from "./mailer";
import { adminRecipients } from "./os-alerts";
import { hardNote, type Job, type JobStep } from "./xen-update-jobs";
import { formatDateTime } from "./date-format";
import { serverDateFormat } from "./display-settings";
import { PdfReport, type Rgb } from "./pdf";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

type Tone = "ok" | "warn" | "bad";

const TONE: Record<Tone, { ink: string; fill: string; pdfInk: Rgb; pdfFill: Rgb }> = {
  ok: { ink: "#15803d", fill: "#dcfce7", pdfInk: [21, 128, 61], pdfFill: [220, 252, 231] },
  warn: { ink: "#b45309", fill: "#fef3c7", pdfInk: [180, 83, 9], pdfFill: [254, 243, 199] },
  bad: { ink: "#b91c1c", fill: "#fee2e2", pdfInk: [185, 28, 28], pdfFill: [254, 226, 226] },
};

function duration(job: Job): string {
  const ms = Date.parse(job.finishedAt ?? "") - Date.parse(job.createdAt);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "under 1 min";
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** Steps grouped by host, in the order they ran. */
function groups(job: Job): { name: string; host: boolean; steps: JobStep[] }[] {
  const out: { name: string; host: boolean; steps: JobStep[] }[] = [];
  for (const s of job.steps) {
    const name = s.hostName ?? "Pool";
    const last = out[out.length - 1];
    if (last && last.name === name) last.steps.push(s);
    else out.push({ name, host: s.host !== null, steps: [s] });
  }
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const upgrade = (job: Job) => job.type === "upgrade";
/** "update" or "upgrade", as the mail and report say it. */
const word = (job: Job) => (upgrade(job) ? "upgrade" : "update");
const updatesOf = (steps: JobStep[]) => Number(/(\d+) update/.exec(steps.find((s) => s.kind === "apply")?.label ?? "")?.[1] ?? 0);

/** One line for the hosts that went through: how many, with how many updates, restarted or not. */
function summary(job: Job, hosts: { name: string; steps: JobStep[] }[], ok: { name: string; steps: JobStep[] }[]): string {
  if (!hosts.length) return "";
  if (upgrade(job)) {
    const done = Object.values(job.upgrade?.hosts ?? {}).filter((x) => x.to);
    const to = [...new Set(done.map((x) => x.to))];
    if (!done.length) return `No host was upgraded (of ${hosts.length}).`;
    const who = done.length === hosts.length ? (hosts.length === 1 ? done[0].name : plural(hosts.length, "host")) : `${done.length} of ${hosts.length} hosts`;
    return `${who} upgraded${to.length === 1 ? ` to ${to[0]}` : ""}.`;
  }
  if (!ok.length) return `No host was updated (of ${hosts.length}).`;
  const counts = new Set(ok.map((g) => updatesOf(g.steps)).filter((n) => n > 0));
  const each = counts.size === 1 ? [...counts][0] : null;
  const restarted = ok.filter((g) => g.steps.some((s) => s.kind === "reboot" && s.state === "done")).length;
  const back = job.steps.some((s) => s.kind === "vms-back" && s.state === "done");
  const who = ok.length === hosts.length ? (hosts.length === 1 ? ok[0].name : plural(hosts.length, "host")) : `${ok.length} of ${hosts.length} hosts`;
  return [
    `${who} updated`,
    each ? ` (${hosts.length === 1 ? plural(each, "update") : `${plural(each, "update")} each`})` : "",
    restarted === ok.length ? ", restarted" : restarted ? `, ${restarted} restarted` : "",
    back ? ". VMs moved back" : "",
    ".",
  ].join("");
}

/** What someone should know or do: VMs that had an outage or are still off, and what went wrong on the way. */
function toNote(job: Job): string[] {
  const vms = job.vgpuStopped ?? [];
  const out: string[] = [];
  const noTools = vms.filter((x) => x.reason === "no-tools" && x.started);
  if (noTools.length) {
    const hard = noTools.filter((x) => x.hard);
    out.push(
      `Without VM Tools, so shut down and started again on another host (a short outage each): ${noTools.map((x) => x.name).join(", ")}.` +
        (hard.length === noTools.length
          ? " None shut down by itself. All were switched off the hard way."
          : hard.length
            ? ` Switched off the hard way, as they did not shut down by themselves: ${hard.map((x) => x.name).join(", ")}.`
            : ""),
    );
  }
  const vgpu = vms.filter((x) => (x.reason ?? "vgpu") === "vgpu" && x.started);
  if (vgpu.length) out.push(`With a vGPU, shut down for the update and started again: ${vgpu.map((x) => x.name).join(", ")}.`);
  // The notes from the run -- among them the VMs still switched off --, not the
  // plan's warnings (known before it started), nor what is said above already.
  const said = new Set(vms.filter((x) => x.hard).map((x) => hardNote(x.name)));
  return [...out, ...job.notes.slice(job.planNotes ?? 0).filter((n) => !said.has(n))];
}

interface Outcome {
  /** "Completed", "Completed with warnings", "Failed", ... */
  status: string;
  tone: Tone;
  attention: string[];
}

function outcome(job: Job): Outcome {
  const attention = [...(job.error ? [job.error] : []), ...toNote(job)];
  const open = job.steps.some((s) => s.state === "failed" || s.state === "skipped");
  if (job.state === "done") {
    return attention.length || open ? { status: "Completed with warnings", tone: "warn", attention } : { status: "Completed", tone: "ok", attention };
  }
  if (job.state === "stopped") return { status: "Stopped", tone: "warn", attention };
  if (job.state === "interrupted") return { status: "Interrupted", tone: "bad", attention };
  return { status: "Failed", tone: "bad", attention };
}

const STEP_STATE: Record<JobStep["state"], string> = { done: "Done", failed: "Failed", skipped: "Skipped", running: "Running", todo: "Not run" };

function facts(job: Job, o: Outcome): [string, string][] {
  const fmt = serverDateFormat();
  const all = groups(job);
  const hosts = all.filter((g) => g.host);
  const ok = hosts.filter((g) => g.steps.every((s) => s.state === "done"));
  return [
    ["Pool", job.poolName],
    ["Started by", job.by],
    ["Started", formatDateTime(job.createdAt, fmt, { seconds: false })],
    ...(job.finishedAt ? ([["Ended", `${formatDateTime(job.finishedAt, fmt, { seconds: false })}${duration(job) ? ` (${duration(job)})` : ""}`]] as [string, string][]) : []),
    ...(job.stopRequested ? ([["Stopped by", job.stopRequested.by]] as [string, string][]) : []),
    ...(upgrade(job) ? ([["Mode", job.upgrade?.mode === "manual" ? "Manual" : `Automatic${job.upgrade?.url ? `, ${job.upgrade.url}` : ""}`]] as [string, string][]) : []),
    ...(hosts.length ? ([["Hosts", summary(job, hosts, ok)]] as [string, string][]) : []),
    ["Attention", o.attention.length ? `${plural(o.attention.length, "item")}, see the attached report` : "None"],
  ];
}

const fileDate = (iso: string) => (iso || new Date().toISOString()).slice(0, 10);
const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "pool";

/** The PDF report of an ended update. */
export function updateReport(job: Job): { filename: string; content: Buffer } {
  const o = outcome(job);
  const fmt = serverDateFormat();
  const doc = new PdfReport({
    title: `XenMan · XenServer ${word(job)} report · ${job.poolName}`,
    footer: `Created ${formatDateTime(new Date().toISOString(), fmt, { seconds: false })} by XenMan`,
  });
  const t = TONE[o.tone];
  doc.banner(`${upgrade(job) ? "Rolling pool upgrade" : "Update"} ${o.status.toLowerCase()}`, `Pool ${job.poolName}`, t.pdfFill, t.pdfInk);

  doc.heading("Summary");
  doc.keyValues(facts(job, o).map(([k, v]) => (k === "Attention" ? [k, o.attention.length ? plural(o.attention.length, "item") : "None"] : [k, v])));

  const hosts = groups(job).filter((g) => g.host);
  if (hosts.length && upgrade(job)) {
    doc.heading("Hosts");
    doc.table(
      [
        { header: "Host", width: 3.2 },
        { header: "From", width: 2.4 },
        { header: "To", width: 2.4 },
        { header: "Result", width: 2.4 },
      ],
      Object.values(job.upgrade?.hosts ?? {}).map((x) => {
        const g = hosts.find((y) => y.name === x.name);
        const failed = g?.steps.some((s) => s.state === "failed") ?? false;
        const result = x.to ? (failed ? "Upgraded, with errors" : "Upgraded") : x.skipped ? "Skipped" : failed ? "Failed" : "Not upgraded";
        return {
          cells: [x.name, x.from, x.to ?? "-", result],
          color: x.to && !failed ? TONE.ok.pdfInk : failed ? TONE.bad.pdfInk : TONE.warn.pdfInk,
        };
      }),
    );
  } else if (hosts.length) {
    doc.heading("Hosts");
    doc.table(
      [
        { header: "Host", width: 4 },
        { header: "Updates", width: 1.4, align: "right" },
        { header: "Restarted", width: 1.6 },
        { header: "Result", width: 2.4 },
      ],
      hosts.map((g) => {
        const failed = g.steps.some((s) => s.state === "failed");
        const skipped = g.steps.some((s) => s.state === "skipped" || s.state === "todo");
        const n = updatesOf(g.steps);
        return {
          cells: [
            g.name,
            n ? String(n) : "-",
            g.steps.some((s) => s.kind === "reboot" && s.state === "done") ? "Yes" : "No",
            failed ? "Failed" : skipped ? "Not completed" : "Updated",
          ],
          color: failed ? TONE.bad.pdfInk : skipped ? TONE.warn.pdfInk : TONE.ok.pdfInk,
        };
      }),
    );
  }

  doc.heading("Items requiring attention");
  if (o.attention.length) for (const a of o.attention) doc.bullet(a);
  else doc.paragraph("None.", { color: [113, 113, 122] });

  doc.heading("Step log");
  for (const g of groups(job)) {
    doc.paragraph(g.name, { size: 10, bold: true, gap: 2 });
    doc.table(
      [
        { header: "Started", width: 2.2 },
        { header: "Step", width: 3.8 },
        { header: "Details", width: 3.7 },
        { header: "Result", width: 1.3 },
      ],
      g.steps.map((s) => ({
        cells: [s.startedAt ? formatDateTime(s.startedAt, fmt, { seconds: false }) : "", s.label, s.detail ?? "", STEP_STATE[s.state]],
        color: s.state === "failed" ? TONE.bad.pdfInk : s.state === "done" ? TONE.ok.pdfInk : TONE.warn.pdfInk,
      })),
    );
  }
  if (job.link) doc.paragraph(`Every step in XenMan: ${job.link}`, { size: 9, color: [113, 113, 122] });

  return { filename: `XenMan-${upgrade(job) ? "Upgrade" : "Update"}-Report_${fileSafe(job.poolName)}_${fileDate(job.finishedAt ?? job.createdAt)}.pdf`, content: doc.render() };
}

/** A short mail in a fixed layout: a title with its status, key facts, a button. */
function layout(title: string, tone: Tone, status: string, rows: [string, string][], button?: { href: string; label: string }, note?: string): string {
  const t = TONE[tone];
  return `<div style="background:#f4f4f5;padding:24px 12px;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#18181b">
<table role="presentation" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:6px;border-collapse:separate">
<tr><td style="padding:20px 24px;border-bottom:1px solid #e4e4e7">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
<td style="font-size:17px;font-weight:600">${esc(title)}</td>
<td align="right"><span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${t.fill};color:${t.ink};font-size:12px;font-weight:600;white-space:nowrap">${esc(status)}</span></td>
</tr></table></td></tr>
<tr><td style="padding:16px 24px">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="font-size:14px">
${rows.map(([k, v]) => `<tr><td style="padding:5px 12px 5px 0;color:#71717a;white-space:nowrap;vertical-align:top;width:110px">${esc(k)}</td><td style="padding:5px 0">${esc(v)}</td></tr>`).join("\n")}
</table>
${note ? `<p style="margin:14px 0 0;font-size:14px">${esc(note)}</p>` : ""}
${button ? `<p style="margin:20px 0 4px"><a href="${esc(button.href)}" style="display:inline-block;background:#1d6576;color:#ffffff;text-decoration:none;padding:9px 16px;border-radius:6px;font-size:14px;font-weight:600">${esc(button.label)}</a></p>` : ""}
</td></tr>
<tr><td style="padding:12px 24px;border-top:1px solid #e4e4e7;font-size:12px;color:#a1a1aa">Sent by XenMan</td></tr>
</table></div>`;
}

export function jobMail(job: Job): { subject: string; text: string; html: string; attachments: { filename: string; content: Buffer; contentType: string }[] } {
  const o = outcome(job);
  const title = upgrade(job) ? `Rolling pool upgrade ${o.status.toLowerCase()}` : `XenServer update ${o.status.toLowerCase()}`;
  const subject = upgrade(job)
    ? `XenMan: rolling pool upgrade of pool ${job.poolName} ${o.status.toLowerCase()}`
    : `XenMan: XenServer update of pool ${job.poolName} ${o.status.toLowerCase()}`;
  const rows = facts(job, o);
  const report = updateReport(job);
  const text = [
    `${title}`,
    "",
    ...rows.map(([k, v]) => `${k.padEnd(12)} ${v}`),
    "",
    `The report is attached: ${report.filename}`,
    ...(job.link ? [`Open in XenMan: ${job.link}`] : []),
  ].join("\n");
  const html = layout(title, o.tone, o.status, rows, job.link ? { href: job.link, label: "Open in XenMan" } : undefined);
  return { subject, text, html, attachments: [{ filename: report.filename, content: report.content, contentType: "application/pdf" }] };
}

/**
 * The update waits for an administrator (Job.attention): what holds it, what
 * the button in XenMan does, and where it is.
 */
export function attentionMail(job: Job): { subject: string; text: string; html: string } {
  const a = job.attention!;
  const subject = `XenMan: action required, ${upgrade(job) ? "rolling pool upgrade" : "update"} of pool ${job.poolName} paused`;
  const title = upgrade(job) ? "Rolling pool upgrade paused" : "XenServer update paused";
  const rows: [string, string][] = [
    ["Pool", job.poolName],
    ["Started by", job.by],
    ["Paused since", formatDateTime(a.since, serverDateFormat(), { seconds: false })],
    ["Reason", a.reason],
    [
      "Action",
      a.kind === "install" || a.kind === "same-version"
        ? `Restart ${a.hostNames.join(", ")} or skip it, or stop the upgrade.`
        : a.kind === "certificate"
          ? "Trust the new certificate, then continue the upgrade, or stop it."
          : `Restart the toolstack of ${a.coordinatorName} and continue, or stop the update.`,
    ],
  ];
  const text = [title, "", ...rows.map(([k, v]) => `${k.padEnd(13)} ${v}`), ...(job.link ? ["", `Open in XenMan: ${job.link}`] : [])].join("\n");
  const html = layout(title, "warn", "Action required", rows, job.link ? { href: job.link, label: "Open in XenMan" } : undefined);
  return { subject, text, html };
}

async function send(mail: {
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
}): Promise<{ sent: boolean; detail: string }> {
  const to = adminRecipients();
  if (!smtpConfigured()) return { sent: false, detail: "not sent: no mail server is set up" };
  if (!to.length) return { sent: false, detail: "not sent: no administrator has an email address" };
  try {
    await sendMail({ to, ...mail });
    return { sent: true, detail: `sent to ${to.length} administrator${to.length === 1 ? "" : "s"}` };
  } catch (err) {
    return { sent: false, detail: `not sent: ${err instanceof Error ? err.message : "mail server error"}` };
  }
}

/** Sends it; what came of it, for the audit log. Never throws. */
export function mailJobEnded(job: Job): Promise<{ sent: boolean; detail: string }> {
  return send(jobMail(job));
}

/** The update waits for an administrator. Never throws. */
export function mailJobAttention(job: Job): Promise<{ sent: boolean; detail: string }> {
  return send(attentionMail(job));
}
