import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { config } from "./config.js";

/** Same as the Supabase free plan. An hour at 32 kbps is about 15 MB. */
export const MAX_AUDIO_BYTES = 50 * 1024 * 1024;

export class TooLarge extends Error {}

const supabase = () => !!(config.supabaseUrl && config.supabaseKey);
const auth = () => ({ apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}` });
const base = () => `${config.supabaseUrl}/storage/v1`;
const local = (key: string) => join(config.dataDir, "audio", key);

/** Creates the private bucket the first time. */
export async function prepareStorage() {
  if (!config.keepAudio || !supabase()) return;
  const found = await fetch(`${base()}/bucket/${config.audioBucket}`, { headers: auth() });
  if (found.ok) {
    if (((await found.json()) as { public?: boolean }).public) throw new Error(`The "${config.audioBucket}" bucket is public. Make it private in Supabase first.`);
    return;
  }
  const made = await fetch(`${base()}/bucket`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json" },
    body: JSON.stringify({ id: config.audioBucket, name: config.audioBucket, public: false, file_size_limit: MAX_AUDIO_BYTES }),
  });
  if (!made.ok) throw new Error(`Couldn't create the audio bucket: ${await made.text()}`);
}

/** Where the browser should send the recording. Null means: to this server. */
export async function uploadUrl(key: string): Promise<string | null> {
  if (!supabase()) return null;
  const res = await fetch(`${base()}/object/upload/sign/${config.audioBucket}/${key}`, { method: "POST", headers: { ...auth(), "Content-Type": "application/json", "x-upsert": "true" }, body: "{}" });
  if (!res.ok) throw new Error(`Couldn't prepare the upload: ${await res.text()}`);
  return base() + ((await res.json()) as { url: string }).url;
}

export async function saveLocal(key: string, body: Readable) {
  const path = local(key);
  await mkdir(dirname(path), { recursive: true });
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _, done) {
      size += chunk.length;
      done(size > MAX_AUDIO_BYTES ? new TooLarge() : null, chunk);
    },
  });
  try {
    await pipeline(body, limit, createWriteStream(`${path}.part`));
    await rename(`${path}.part`, path);
  } catch (e) {
    await rm(`${path}.part`, { force: true });
    throw e;
  }
}

export async function audioExists(key: string) {
  if (supabase()) return (await fetch(`${base()}/object/info/${config.audioBucket}/${key}`, { headers: auth() })).ok;
  return stat(local(key)).then((s) => s.size > 0, () => false);
}

/** A short-lived address to play from, or null when the file is on this server. */
export async function playUrl(key: string): Promise<string | null> {
  if (!supabase()) return null;
  const res = await fetch(`${base()}/object/sign/${config.audioBucket}/${key}`, { method: "POST", headers: { ...auth(), "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: 6 * 3600 }) });
  if (!res.ok) throw new Error(`Couldn't open the recording: ${await res.text()}`);
  return base() + ((await res.json()) as { signedURL: string }).signedURL;
}

/** Local file with support for byte ranges, which players need for seeking. */
export async function readLocal(key: string, range?: string) {
  const { size } = await stat(local(key));
  const m = /^bytes=(\d*)-(\d*)$/.exec(range ?? "");
  if (!m || (!m[1] && !m[2])) return { status: 200 as const, size, length: size, stream: createReadStream(local(key)) };
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const to = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (from > to) return { status: 416 as const, size };
  return { status: 206 as const, size, length: to - from + 1, range: `bytes ${from}-${to}/${size}`, stream: createReadStream(local(key), { start: from, end: to }) };
}
