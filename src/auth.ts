import { and, eq, gt, lt } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";
import type { Db } from "./db.js";
import { attempts, clients, sessions } from "./schema.js";
import { newToken, sha256 } from "./secrets.js";

export class HttpError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

type Kind = "admin" | "client" | "signup";
const MINUTE = 60_000;
const LIFE: Record<Kind, number> = { admin: 12 * 60 * MINUTE, client: 60 * 24 * 60 * MINUTE, signup: 30 * MINUTE };
const COOKIE: Record<Kind, string> = { admin: "sajj_admin", client: "sajj_session", signup: "sajj_signup" };

const cookieOptions = { path: "/", httpOnly: true, sameSite: "lax", secure: config.production } as const;

export async function startSession(db: Db, reply: FastifyReply, kind: Kind, clientId: string | null) {
  const token = newToken();
  await db.delete(sessions).where(lt(sessions.expiresAt, new Date()));
  await db.insert(sessions).values({ tokenHash: sha256(token), kind, clientId, expiresAt: new Date(Date.now() + LIFE[kind]) });
  reply.setCookie(COOKIE[kind], token, { ...cookieOptions, maxAge: LIFE[kind] / 1000 });
}

export async function endSession(db: Db, req: FastifyRequest, reply: FastifyReply, kind: Kind) {
  const token = req.cookies[COOKIE[kind]];
  if (token) await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
  reply.clearCookie(COOKIE[kind], cookieOptions);
}

async function findSession(db: Db, req: FastifyRequest, kind: Kind) {
  const token = req.cookies[COOKIE[kind]];
  if (!token) return undefined;
  const [row] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256(token)), eq(sessions.kind, kind), gt(sessions.expiresAt, new Date())));
  return row;
}

export async function requireAdmin(db: Db, req: FastifyRequest) {
  if (!(await findSession(db, req, "admin"))) throw new HttpError(401, "Sign in first.");
}

export async function requireClient(db: Db, req: FastifyRequest, kind: "client" | "signup" = "client") {
  const session = await findSession(db, req, kind);
  const [client] = session?.clientId ? await db.select().from(clients).where(eq(clients.id, session.clientId)) : [];
  if (!client) throw new HttpError(401, "Sign in first.");
  return client;
}

/* Wrong passwords: five tries, then a wait that doubles from one minute up to an hour. */
const MAX_TRIES = 5;

export async function lockedUntil(db: Db, key: string) {
  const [row] = await db.select().from(attempts).where(eq(attempts.key, key));
  const until = row?.lockedUntil?.getTime() ?? 0;
  return until > Date.now() ? until : 0;
}

export async function wrongPassword(db: Db, key: string) {
  const [row] = await db.select().from(attempts).where(eq(attempts.key, key));
  const tries = (row?.tries ?? 0) + 1;
  const locked = tries >= MAX_TRIES;
  const locks = (row?.locks ?? 0) + (locked ? 1 : 0);
  const until = locked ? Date.now() + Math.min(60, 2 ** (locks - 1)) * MINUTE : 0;
  const next = { tries: locked ? 0 : tries, locks, lockedUntil: until ? new Date(until) : null };
  await db.insert(attempts).values({ key, ...next }).onConflictDoUpdate({ target: attempts.key, set: next });
  return locked ? ({ ok: false, reason: "locked", until } as const) : ({ ok: false, reason: "wrong", triesLeft: MAX_TRIES - tries } as const);
}

export const clearAttempts = (db: Db, key: string) => db.delete(attempts).where(eq(attempts.key, key));
