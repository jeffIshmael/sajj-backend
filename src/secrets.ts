import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password.normalize("NFKC"), salt, 32)).toString("hex")}`;
}

export async function checkPassword(password: string, stored: string | null) {
  // Does the same work when there is nothing to compare with, so timing doesn't reveal which accounts exist.
  const [salt = "", hash = ""] = (stored ?? `${"00".repeat(16)}:${"00".repeat(32)}`).split(":");
  const right = timingSafeEqual(await derive(password.normalize("NFKC"), Buffer.from(salt, "hex"), 32), Buffer.from(hash, "hex"));
  return right && stored !== null;
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
export const sameText = (a: string, b: string) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
export const newToken = () => randomBytes(32).toString("base64url");

const key = (secret: string) => createHash("sha256").update(`first-password:${secret}`).digest();

export function encrypt(text: string, secret: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(secret), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

/** Null when it can't be read, for example after APP_SECRET was changed. */
export function decrypt(sealed: string, secret: string) {
  try {
    const raw = Buffer.from(sealed, "base64");
    const d = createDecipheriv("aes-256-gcm", key(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

const WORDS =
  "acacia amber anchor apricot autumn bamboo banjo basil basket beacon breeze button candle canoe cedar cherry clover cobalt copper coral cotton dancer desert dolphin ember falcon fiddle forest garden ginger guitar hammer harbour hazel honey indigo island ivory jasmine juniper kettle lagoon lantern lemon lily maize mango maple marble meadow melon mosaic olive orchid pebble pepper petal planet pocket rabbit ribbon river saddle saffron sandal silver sparrow spice summer sunset tamarind temple thunder timber tulip valley velvet violet walnut willow window winter zebra".split(" ");

/** Easy to read out over the phone, for example "maize-lantern-4821". */
export function firstTimePassword() {
  const a = randomInt(WORDS.length);
  const b = (a + 1 + randomInt(WORDS.length - 1)) % WORDS.length;
  return `${WORDS[a]}-${WORDS[b]}-${randomInt(1000, 10000)}`;
}

/** No look-alike characters, because people do type these. */
export function newSlug() {
  const alphabet = "23456789abcdefghjkmnpqrstvwxyz";
  return Array.from({ length: 12 }, () => alphabet[randomInt(alphabet.length)]).join("");
}
