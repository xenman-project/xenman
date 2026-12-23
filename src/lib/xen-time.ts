/** XAPI's "20230101T12:00:00Z" (no dashes in the date), in milliseconds. */
export function parseXenTimestamp(ts: string): number {
  const m = ts.match(/^(\d{4})(\d{2})(\d{2})T(\d{2}):(\d{2}):(\d{2})Z?$/);
  if (m) return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`);
  // Fallback for compact format without colons: "20230101T120000Z"
  const m2 = ts.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (m2) return Date.parse(`${m2[1]}-${m2[2]}-${m2[3]}T${m2[4]}:${m2[5]}:${m2[6]}Z`);
  return Date.parse(ts);
}

/** How long ago that was: "12d 3h", "4h 10m", "5m". */
export function formatUptime(isoTimestamp: string): string {
  const start = parseXenTimestamp(isoTimestamp);
  if (isNaN(start)) return "—";
  let seconds = Math.floor((Date.now() - start) / 1000);
  if (seconds < 0) seconds = 0;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (parts.length === 0 || (days === 0 && minutes > 0)) parts.push(`${minutes}m`);
  return parts.join(" ");
}
