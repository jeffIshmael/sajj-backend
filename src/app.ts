import cookie from "@fastify/cookie";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import mammoth from "mammoth";
import type { Readable } from "node:stream";
import { clearAttempts, endSession, HttpError, lockedUntil, requireAdmin, requireClient, startSession, wrongPassword } from "./auth.js";
import { config } from "./config.js";
import type { Db } from "./db.js";
import * as modal from "./modal.js";
import { clients, interviews, sessions, type ClientRow, type InterviewRow } from "./schema.js";
import { checkPassword, decrypt, encrypt, firstTimePassword, hashPassword, newSlug, sameText, sha256 } from "./secrets.js";
import { audioExists, MAX_AUDIO_BYTES, playUrl, readLocal, saveLocal, TooLarge, uploadUrl } from "./storage.js";
import { cleanHtml, digestDocx, findPassage, paragraphs, plainText, type Passage } from "./transcript.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOCX_LIMIT = 10 * 1024 * 1024;
/** Scores seen from the answer service: about -10 for unrelated text, and from -2 up to 6 for real matches. */
const MIN_SCORE = -6;

type Body = Record<string, unknown>;
const bodyOf = (req: FastifyRequest) => (req.body && typeof req.body === "object" ? (req.body as Body) : {});

function text(body: Body, name: string, label: string, max: number, optional = false) {
  const value = typeof body[name] === "string" ? body[name].trim() : "";
  if (!value && !optional) throw new HttpError(400, `${label} is missing.`);
  if (value.length > max) throw new HttpError(400, `${label} is too long.`);
  return value;
}

function idOf(req: FastifyRequest) {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) throw new HttpError(404, "Not found.");
  return id;
}

export async function buildApp(db: Db, opts: { logger?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: true, bodyLimit: 8 * 1024 * 1024 });
  await app.register(cookie);
  // Recordings and uploaded facts arrive as plain file bodies and are read by their own routes.
  app.addContentTypeParser(/^(audio\/.+|application\/octet-stream)/, (_req, payload, done) => done(null, payload));

  app.setErrorHandler((error: Error & { statusCode?: number }, req, reply) => {
    const status = error.statusCode && error.statusCode < 500 ? error.statusCode : 500;
    if (status === 500) {
      req.log.error(error);
      if (!opts.logger) console.error(error);
    }
    void reply.status(status).send({ error: status === 500 ? "Something went wrong on the server." : error.message });
  });

  app.get("/health", async () => ({ status: "ok" }));

  /* ---------------------------------------------------------------- admin */

  app.post("/api/admin/sign-in", async (req, reply) => {
    const body = bodyOf(req);
    const email = text(body, "email", "Email", 200).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    const until = await lockedUntil(db, "admin");
    if (until) return { ok: false, reason: "locked", until };
    const right = sameText(email, config.adminEmail) && !!config.adminPassword && sameText(password, config.adminPassword);
    if (!right) return wrongPassword(db, "admin");
    await clearAttempts(db, "admin");
    await startSession(db, reply, "admin", null);
    return { ok: true, email: config.adminEmail };
  });

  app.post("/api/admin/sign-out", async (req, reply) => {
    await endSession(db, req, reply, "admin");
    return { ok: true };
  });

  await app.register(async (admin) => {
    admin.addHook("onRequest", (req) => requireAdmin(db, req));

    admin.get("/api/admin/me", async () => ({ email: config.adminEmail, keepAudio: config.keepAudio }));

    admin.get("/api/admin/clients", async () => {
      const people = await db.select().from(clients);
      const items = await db.select().from(interviews).orderBy(desc(interviews.createdAt));
      const list = people.map((c) => adminClient(c, items.filter((i) => i.clientId === c.id)));
      const latest = (c: (typeof list)[number]) => c.interviews[0]?.createdAt ?? c.createdAt;
      return { clients: list.sort((a, b) => latest(b) - latest(a)) };
    });

    /** Saves the interview. Safe to repeat with the same id, so a dropped connection can be retried. */
    admin.post("/api/admin/interviews", async (req) => {
      const body = bodyOf(req);
      const id = text(body, "id", "Interview id", 36);
      if (!UUID.test(id)) throw new HttpError(400, "Interview id isn't valid.");
      const recordedOn = text(body, "recordedOn", "Recording date", 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(recordedOn) || Number.isNaN(Date.parse(recordedOn))) throw new HttpError(400, "Recording date isn't valid.");
      const html = cleanHtml(typeof body.html === "string" ? body.html : "");
      if (!paragraphs(html).length) throw new HttpError(400, "The document is empty.");
      const audio = (body.audio ?? {}) as Body;
      const peaks = Array.isArray(audio.peaks) ? audio.peaks.slice(0, 400).map((p) => Math.min(1, Math.max(0, Number(p) || 0))) : null;
      const values = {
        title: text(body, "title", "Title", 200),
        elder: text(body, "elder", "The elder's name", 100),
        recordedOn,
        html,
        facts: text(body, "facts", "Facts", 50_000, true),
        audioName: text(audio, "fileName", "The file name", 300),
        audioDuration: Math.max(0, Number(audio.duration) || 0),
        audioPeaks: peaks,
      };

      const [existing] = await db.select().from(interviews).where(eq(interviews.id, id));
      if (existing && existing.digest !== "waiting") throw new HttpError(409, "This interview was already digested.");

      const result = await db.transaction(async (tx) => {
        let client: ClientRow | undefined;
        let created = false;
        if (existing) {
          [client] = await tx.select().from(clients).where(eq(clients.id, existing.clientId));
        } else if (typeof body.clientId === "string") {
          if (UUID.test(body.clientId)) [client] = await tx.select().from(clients).where(eq(clients.id, body.clientId));
          if (!client) throw new HttpError(404, "That client doesn't exist any more.");
        } else {
          const person = (body.person ?? {}) as Body;
          const name = text(person, "name", "Name", 100);
          const email = text(person, "email", "Email", 200).toLowerCase();
          if (!EMAIL.test(email)) throw new HttpError(400, "Enter a full email address, like name@example.com.");
          const first = firstTimePassword();
          [client] = await tx
            .insert(clients)
            .values({ name, email, slug: newSlug(), firstPasswordEnc: encrypt(first, config.appSecret), firstPasswordHash: await hashPassword(first) })
            .onConflictDoNothing({ target: clients.email })
            .returning();
          if (!client) throw new HttpError(409, "A client already uses this email.");
          created = true;
        }
        if (existing) await tx.update(interviews).set(values).where(eq(interviews.id, id));
        else await tx.insert(interviews).values({ id, clientId: client!.id, ...values });
        return { client: client!, created };
      });
      return {
        clientId: result.client.id,
        created: result.created,
        // Where to send the recording; null when recordings aren't kept.
        uploadTo: config.keepAudio ? ((await uploadUrl(id)) ?? `/api/admin/interviews/${id}/audio`) : null,
      };
    });

    admin.put("/api/admin/interviews/:id/audio", { bodyLimit: MAX_AUDIO_BYTES }, async (req) => {
      const interview = await getInterview(idOf(req));
      if (!config.keepAudio || interview.digest !== "waiting") throw new HttpError(409, "This interview doesn't take a recording.");
      try {
        await saveLocal(interview.id, req.body as Readable);
      } catch (e) {
        if (e instanceof TooLarge) throw new HttpError(413, "The recording is over 50 MB.");
        throw e;
      }
      return { ok: true };
    });

    /** Sends the document to the answer service. Returns at once; the client list shows how it's going. */
    admin.post("/api/admin/interviews/:id/digest", async (req) => {
      const interview = await getInterview(idOf(req));
      if (interview.digest === "digested" || interview.digest === "digesting") return { ok: true };
      if (config.keepAudio && !interview.audioKey && (await audioExists(interview.id))) {
        await db.update(interviews).set({ audioKey: interview.id }).where(eq(interviews.id, interview.id));
      }
      const [claimed] = await db
        .update(interviews)
        .set({ digest: "digesting", digestError: null })
        .where(and(eq(interviews.id, interview.id), inArray(interviews.digest, ["waiting", "failed"])))
        .returning();
      if (claimed) void enqueue(claimed.id, claimed.clientId);
      return { ok: true };
    });

    admin.get("/api/admin/interviews/:id", async (req) => {
      const i = await getInterview(idOf(req));
      return { html: i.html, facts: i.facts };
    });

    admin.get("/api/admin/interviews/:id/audio", async (req, reply) => sendAudio(await getInterview(idOf(req)), req, reply));

    /** A new first-time password, for someone who forgot theirs. Signs them out everywhere. */
    admin.post("/api/admin/clients/:id/password", async (req) => {
      const id = idOf(req);
      const first = firstTimePassword();
      const [row] = await db
        .update(clients)
        .set({ passwordHash: null, firstPasswordEnc: encrypt(first, config.appSecret), firstPasswordHash: await hashPassword(first) })
        .where(eq(clients.id, id))
        .returning();
      if (!row) throw new HttpError(404, "That client doesn't exist any more.");
      await db.delete(sessions).where(eq(sessions.clientId, id));
      await clearAttempts(db, id);
      return { password: first };
    });

    /** Reads the text out of an uploaded facts file. */
    admin.post("/api/admin/facts", { bodyLimit: DOCX_LIMIT }, async (req) => {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.body as Readable) {
        size += (chunk as Buffer).length;
        if (size > DOCX_LIMIT) throw new HttpError(413, "The file is over 10 MB.");
        parts.push(chunk as Buffer);
      }
      const file = Buffer.concat(parts);
      const zipped = file[0] === 0x50 && file[1] === 0x4b;
      try {
        const raw = zipped ? (await mammoth.extractRawText({ buffer: file })).value : new TextDecoder("utf-8", { fatal: true }).decode(file);
        if (raw.includes("\0")) throw new Error("binary");
        return { text: raw.replace(/\r\n?/g, "\n").replace(/\n{2,}/g, "\n").trim() };
      } catch {
        throw new HttpError(400, "That file couldn't be read. Use a .docx or .txt file.");
      }
    });
  });

  /* ----------------------------------------------------------------- user */

  app.get("/api/links/:slug", async (req) => {
    const { slug } = req.params as { slug: string };
    const [c] = await db.select().from(clients).where(eq(clients.slug, slug.toLowerCase()));
    if (!c) throw new HttpError(404, "This link isn't known.");
    return { name: c.name, firstTime: !c.passwordHash, lockedUntil: await lockedUntil(db, c.id) };
  });

  app.post("/api/sign-in", async (req, reply) => {
    const body = bodyOf(req);
    const who = text(body, "who", "Email", 200).toLowerCase();
    const password = typeof body.password === "string" ? body.password.slice(0, 200) : "";
    const [c] = await db.select().from(clients).where(eq(who.includes("@") ? clients.email : clients.slug, who));
    const key = c?.id ?? `unknown:${sha256(who)}`;
    const until = await lockedUntil(db, key);
    if (until) return { ok: false, reason: "locked", until };
    // Phones like to capitalise and add spaces, which a first-time password never has.
    const first = password.trim().toLowerCase();
    const right = c?.passwordHash ? await checkPassword(password, c.passwordHash) : await checkPassword(first, c?.firstPasswordHash ?? null);
    if (c && right) {
      await clearAttempts(db, key);
      await startSession(db, reply, c.passwordHash ? "client" : "signup", c.id);
      return { ok: true, next: c.passwordHash ? "app" : "signup", profile: profile(c) };
    }
    if (c?.passwordHash && (await checkPassword(first, c.firstPasswordHash))) return { ok: false, reason: "old-password" };
    return wrongPassword(db, key);
  });

  app.post("/api/sign-up", async (req, reply) => {
    const c = await requireClient(db, req, "signup");
    const body = bodyOf(req);
    const name = text(body, "name", "Your name", 100);
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length < 8 || password.length > 200) throw new HttpError(400, "Use at least 8 characters.");
    if (await checkPassword(password.trim().toLowerCase(), c.firstPasswordHash)) throw new HttpError(400, "Choose something different from your first-time password.");
    const [row] = await db.update(clients).set({ name, passwordHash: await hashPassword(password), firstPasswordEnc: null }).where(eq(clients.id, c.id)).returning();
    await db.delete(sessions).where(eq(sessions.clientId, c.id));
    await endSession(db, req, reply, "signup");
    await startSession(db, reply, "client", c.id);
    return profile(row!);
  });

  app.post("/api/sign-out", async (req, reply) => {
    await endSession(db, req, reply, "client");
    return { ok: true };
  });

  app.get("/api/me", async (req) => profile(await requireClient(db, req)));

  /** Everything that has been digested, or is on its way. Half-saved interviews stay hidden. */
  const archiveOf = (clientId: string) =>
    db.select().from(interviews).where(and(eq(interviews.clientId, clientId), ne(interviews.digest, "waiting"))).orderBy(desc(interviews.recordedOn), desc(interviews.createdAt));

  app.get("/api/me/interviews", async (req) => {
    const c = await requireClient(db, req);
    // "Coming soon" in the app while recordings aren't being kept.
    return { audioSoon: !config.keepAudio, interviews: (await archiveOf(c.id)).map((i) => ({ ...familyInterview(i), text: plainText(paragraphs(i.html)) })) };
  });

  app.get("/api/me/interviews/:id", async (req) => {
    const i = await ownInterview(req);
    return { ...familyInterview(i), html: i.html };
  });

  app.get("/api/me/interviews/:id/audio", async (req, reply) => sendAudio(await ownInterview(req), req, reply));

  const asked = new Map<string, number[]>();
  app.post("/api/me/ask", async (req) => {
    const c = await requireClient(db, req);
    const body = bodyOf(req);
    const question = text(body, "question", "Your question", 1000);
    const previous = text(body, "previous", "The last question", 1000, true);

    const recent = (asked.get(c.id) ?? []).filter((t) => t > Date.now() - 60_000);
    if (recent.length >= 12) throw new HttpError(429, "That's a lot of questions at once. Wait a minute and ask again.");
    asked.set(c.id, [...recent, Date.now()]);

    const archive = await archiveOf(c.id);
    // Every document carries all the facts known when it was digested, so the newest one knows most.
    const newest = archive.filter((i) => i.digest === "digested").sort((a, b) => (b.digestedAt?.getTime() ?? 0) - (a.digestedAt?.getTime() ?? 0))[0];
    if (!newest) return { text: "Your family's interviews are still being prepared. Try again in a few minutes.", passages: [] };

    // The answer service doesn't remember the conversation, so a short follow-up carries the question before it.
    const followUp = previous && question.split(/\s+/).length <= 6 && /^(tell me more|more|go on|and|what else|anything else|why|how so|really|what about|who|when|where)\b/i.test(question);
    const full = followUp ? `${previous} ${question}` : question;

    let result: modal.QueryResult;
    try {
      result = await modal.query(c.email, full, `${newest.id}.docx`);
    } catch (e) {
      req.log.error(e);
      throw new HttpError(424, "The answer service didn't reply. Ask again in a moment.");
    }
    const about = `${full} ${result.llm_response}`;
    const items = archive.map((i) => ({ id: i.id, title: i.title, elder: i.elder, duration: i.audioDuration, paras: paragraphs(i.html) }));
    const passages: Passage[] = [];
    for (const r of [...(result.results ?? [])].sort((a, b) => b.rerank_score - a.rerank_score)) {
      if (r.rerank_score < MIN_SCORE || passages.length === 3) break;
      const p = findPassage(r.text, about, items);
      if (p && !passages.some((q) => q.interviewId === p.interviewId && q.words[0]?.[1] === p.words[0]?.[1] && q.words[0]?.[0] === p.words[0]?.[0])) passages.push(p);
    }
    const withAudio = new Set(archive.filter((i) => i.audioKey).map((i) => i.id));
    return { text: result.llm_response.trim(), passages: passages.map((p) => ({ ...p, hasAudio: withAudio.has(p.interviewId) && p.start !== null })) };
  });

  /* -------------------------------------------------------------- helpers */

  async function getInterview(id: string) {
    const [row] = await db.select().from(interviews).where(eq(interviews.id, id));
    if (!row) throw new HttpError(404, "That interview doesn't exist.");
    return row;
  }

  async function ownInterview(req: FastifyRequest) {
    const c = await requireClient(db, req);
    const [row] = await db.select().from(interviews).where(and(eq(interviews.id, idOf(req)), eq(interviews.clientId, c.id), ne(interviews.digest, "waiting")));
    if (!row) throw new HttpError(404, "That interview isn't here.");
    return row;
  }

  async function sendAudio(i: InterviewRow, req: FastifyRequest, reply: FastifyReply) {
    if (!i.audioKey) throw new HttpError(404, "There is no recording for this interview.");
    const url = await playUrl(i.audioKey);
    void reply.header("Cache-Control", "private, no-store");
    if (url) return reply.redirect(url, 302);
    const file = await readLocal(i.audioKey, req.headers.range);
    void reply.header("Accept-Ranges", "bytes").status(file.status);
    if (file.status === 416) return reply.header("Content-Range", `bytes */${file.size}`).send();
    if (file.status === 206) void reply.header("Content-Range", file.range);
    return reply.header("Content-Type", "audio/mpeg").header("X-Content-Type-Options", "nosniff").header("Content-Length", file.length).send(file.stream);
  }

  /* One document at a time per family. */
  const queues = new Map<string, Promise<void>>();
  function enqueue(id: string, clientId: string) {
    const next = (queues.get(clientId) ?? Promise.resolve()).then(() => runDigest(id));
    queues.set(clientId, next);
    void next.finally(() => queues.get(clientId) === next && queues.delete(clientId));
    return next;
  }

  async function runDigest(id: string) {
    try {
      const i = await getInterview(id);
      const [c] = await db.select().from(clients).where(eq(clients.id, i.clientId));
      const all = await db.select({ facts: interviews.facts }).from(interviews).where(eq(interviews.clientId, i.clientId)).orderBy(interviews.createdAt);
      const facts = [...new Set(all.flatMap((r) => r.facts.split("\n")).map((f) => f.trim()).filter(Boolean))];
      const docx = await digestDocx(paragraphs(i.html), facts);
      await modal.digest(c!.email, `${i.id}.docx`, new Uint8Array(docx));
      await db.update(interviews).set({ digest: "digested", digestedAt: new Date(), digestError: null }).where(eq(interviews.id, id));
    } catch (e) {
      console.error(`Digest of ${id} failed:`, e);
      const message = e instanceof Error ? e.message.slice(0, 300) : "Unknown error";
      await db.update(interviews).set({ digest: "failed", digestError: message }).where(eq(interviews.id, id)).catch(() => {});
    }
  }

  // Anything cut off by a restart can be tried again from admin.
  await db.update(interviews).set({ digest: "failed", digestError: "The server restarted before this finished." }).where(eq(interviews.digest, "digesting"));

  return app;
}

const profile = (c: ClientRow) => ({ slug: c.slug, name: c.name, email: c.email });

const audioOf = (i: InterviewRow) => ({ fileName: i.audioName, duration: i.audioDuration, peaks: i.audioPeaks, stored: !!i.audioKey });

const familyInterview = (i: InterviewRow) => ({ id: i.id, title: i.title, elder: i.elder, recordedOn: i.recordedOn, audio: audioOf(i) });

const adminClient = (c: ClientRow, items: InterviewRow[]) => ({
  id: c.id,
  name: c.name,
  email: c.email,
  link: `${config.clientOrigin}/i/${c.slug}`,
  signedUp: !!c.passwordHash,
  /** Null once they have chosen their own, or if APP_SECRET changed since. */
  password: !c.passwordHash && c.firstPasswordEnc ? decrypt(c.firstPasswordEnc, config.appSecret) : null,
  createdAt: c.createdAt.getTime(),
  interviews: items.map((i) => ({ id: i.id, title: i.title, elder: i.elder, recordedOn: i.recordedOn, createdAt: i.createdAt.getTime(), audio: audioOf(i), digest: i.digest, digestError: i.digestError })),
});
