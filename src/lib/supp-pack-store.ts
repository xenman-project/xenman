// A supplemental pack for a rolling pool upgrade (XenCenter's Upgrade Options:
// "Install a supplemental pack from disk"). XenCenter keeps the file on the
// administrator's machine and uploads it to the pool once the coordinator is
// upgraded; XenMan runs the upgrade itself, so the file the browser sends is
// kept here until then -- and removed once the upgrade has ended, or after a
// day when no upgrade took it up.

import fs from "fs";
import path from "path";
import crypto from "crypto";

const DATA_DIR = process.env.DATA_DIR || "/app/data";
const DIR = path.join(DATA_DIR, "supp-packs");
/** A supplemental pack is an ISO of some hundred megabytes; well above any. */
export const MAX_SUPP_PACK_BYTES = Number(process.env.XENMAN_SUPP_PACK_MAX_BYTES) || 4 * 1024 ** 3;
/** Packs no upgrade took up are removed after this long. */
const KEEP_MS = Number(process.env.XENMAN_SUPP_PACK_KEEP_MS) || 24 * 60 * 60 * 1000;
/** At most this many packs waiting at once: each can be large. */
const MAX_WAITING = 3;

const ID = /^[a-f0-9]{32}$/;

export class SuppPackRefused extends Error {}

export interface SuppPack {
  id: string;
  /** The file name as the browser sent it. */
  name: string;
  size: number;
  by: string;
  hostId: string;
  createdAt: string;
}

/**
 * A pack's file in DIR. The id is checked against ID before it gets here;
 * resolved and checked again so that no path can lead out of DIR.
 */
function packPath(id: string, ext: ".iso" | ".json"): string {
  const root = path.resolve(DIR);
  const file = path.resolve(root, `${id}${ext}`);
  if (!ID.test(id) || !file.startsWith(root + path.sep)) throw new Error("Invalid supplemental pack id");
  return file;
}
const isoFile = (id: string) => packPath(id, ".iso");
const metaFile = (id: string) => packPath(id, ".json");

/** The stored file of a pack, or null if there is none. */
export function suppPackFile(id: string): string | null {
  if (!ID.test(id)) return null;
  return fs.existsSync(isoFile(id)) ? isoFile(id) : null;
}

export function getSuppPack(id: string): SuppPack | null {
  if (!ID.test(id) || !fs.existsSync(isoFile(id))) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile(id), "utf-8")) as SuppPack;
    return meta.id === id ? meta : null;
  } catch {
    return null;
  }
}

export async function removeSuppPack(id: string): Promise<void> {
  if (!ID.test(id)) return;
  await Promise.all([fs.promises.rm(isoFile(id), { force: true }), fs.promises.rm(metaFile(id), { force: true })]);
}

/** Removes packs older than KEEP_MS that no running upgrade uses, and uploads cut short. */
export async function pruneSuppPacks(inUse: Set<string>): Promise<void> {
  let names: string[] = [];
  try {
    names = await fs.promises.readdir(DIR);
  } catch {
    return;
  }
  const now = Date.now();
  for (const n of names) {
    const id = n.replace(/\.(iso|json|part)$/, "");
    if (inUse.has(id)) continue;
    const st = await fs.promises.stat(path.join(DIR, n)).catch(() => null);
    if (st && now - st.mtimeMs > KEEP_MS) await fs.promises.rm(path.join(DIR, n), { force: true });
  }
}

/**
 * WizardHelpers.IsValidFile for an ISO: the extension, and a file a CD
 * reader can open -- here, the ISO 9660 volume descriptor at sector 16.
 */
async function looksLikeIso(file: string): Promise<boolean> {
  const fh = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.alloc(5);
    const { bytesRead } = await fh.read(buf, 0, 5, 16 * 2048 + 1);
    return bytesRead === 5 && buf.toString("latin1") === "CD001";
  } finally {
    await fh.close();
  }
}

/** Streams the browser's file to disk under MAX_SUPP_PACK_BYTES and checks it is an ISO. */
export async function storeSuppPack(
  body: ReadableStream<Uint8Array>,
  expectedBytes: number | null,
  name: string,
  by: string,
  hostId: string,
  inUse: Set<string>,
): Promise<SuppPack> {
  if (!name.toLowerCase().endsWith(".iso")) {
    throw new SuppPackRefused("The selected file does not have a valid extension. The valid extension is *.iso.");
  }
  if (expectedBytes !== null && expectedBytes > MAX_SUPP_PACK_BYTES) throw new SuppPackRefused("The file is too large.");
  await fs.promises.mkdir(DIR, { recursive: true, mode: 0o700 });
  await pruneSuppPacks(inUse);
  const waiting = (await fs.promises.readdir(DIR)).filter((n) => n.endsWith(".iso")).length;
  if (waiting >= MAX_WAITING) throw new SuppPackRefused("Too many supplemental packs are waiting for an upgrade. Try again later.");

  const id = crypto.randomBytes(16).toString("hex");
  const part = path.join(DIR, `${id}.part`);
  const { Readable } = await import("node:stream");
  const { pipeline } = await import("node:stream/promises");
  let written = 0;
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  source.on("data", (chunk: Buffer) => {
    written += chunk.length;
    if (written > MAX_SUPP_PACK_BYTES) source.destroy(new SuppPackRefused("The file is too large."));
  });
  try {
    await pipeline(source, fs.createWriteStream(part, { flags: "wx", mode: 0o600 }));
  } catch (err) {
    await fs.promises.rm(part, { force: true });
    throw err instanceof SuppPackRefused ? err : new SuppPackRefused("The upload failed.");
  }
  // Something between the browser and XenMan can cut a body short without an error.
  if (expectedBytes !== null && written !== expectedBytes) {
    await fs.promises.rm(part, { force: true });
    throw new SuppPackRefused(`The upload arrived incomplete: ${written} of ${expectedBytes} bytes.`);
  }
  if (!written || !(await looksLikeIso(part))) {
    await fs.promises.rm(part, { force: true });
    throw new SuppPackRefused("The selected ISO file is corrupt or contains invalid data.");
  }
  const pack: SuppPack = { id, name, size: written, by, hostId, createdAt: new Date().toISOString() };
  await fs.promises.writeFile(metaFile(id), JSON.stringify(pack), { mode: 0o600 });
  await fs.promises.rename(part, isoFile(id));
  return pack;
}
