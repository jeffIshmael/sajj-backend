import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fakeModal } from "./fakes.ts";

const service = await fakeModal();
Object.assign(process.env, { DATA_DIR: mkdtempSync(join(tmpdir(), "sajj-")), DATABASE_URL: "", ADMIN_EMAIL: "Admin@Example.com", ADMIN_PASSWORD: "right-password", APP_SECRET: "s", MODAL_URL: service.url, SUPABASE_URL: "", KEEP_AUDIO: "true", CLIENT_ORIGIN: "http://user.test" });
const { openDb } = await import("../src/db.ts");
const { buildApp } = await import("../src/app.ts");
const { db, close } = await openDb("", "memory://");
const app = await buildApp(db);
after(async () => {
  await app.close();
  await close();
  service.close();
});

/** A browser: keeps its cookies. */
function browser() {
  const jar: Record<string, string> = {};
  return async (method: "GET" | "POST" | "PUT", url: string, payload?: object | Buffer, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method, url, cookies: jar, headers, ...(payload === undefined ? {} : { payload }) });
    for (const c of res.cookies) if (c.value) jar[c.name] = c.value; else delete jar[c.name];
    let json: any;
    try {
      json = res.json();
    } catch {}
    return { status: res.statusCode, json, res };
  };
}

const timed = (speaker: string, text: string, from: number) =>
  `<p><strong>${speaker}:</strong> ${text.split(" ").map((w, i) => `<span data-t="${from + i * 0.5}">${w}</span>`).join(" ")}</p>`;
const JOSEPH = timed("Interviewer", "How did you start?", 0) + timed("Grandpa Joseph", "I was nineteen. A cousin told me the railway was hiring, so I walked to Nairobi.", 3);
const RUTH = timed("Interviewer", "How do you cook maize?", 0) + timed("Grandma Ruth", "I soak the maize overnight. Salt goes in at the end.", 4);

const interview = (extra: object = {}) => ({ id: randomUUID(), title: "The railway years", elder: "Grandpa Joseph", recordedOn: "2026-10-04", html: JOSEPH, facts: "Joseph was born in 1941.", audio: { fileName: "a.m4a", duration: 12, peaks: [0.5, 2] }, ...extra });

const admin = browser();
const AUDIO = Buffer.from("0123456789");

async function add(body: ReturnType<typeof interview>, withAudio = true) {
  const saved = await admin("POST", "/api/admin/interviews", body);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  if (withAudio) assert.equal((await admin("PUT", saved.json.uploadTo, AUDIO, { "content-type": "audio/mpeg" })).status, 200);
  await admin("POST", `/api/admin/interviews/${body.id}/digest`);
  return saved.json as { clientId: string; created: boolean };
}
const list = async () => (await admin("GET", "/api/admin/clients")).json.clients as any[];
async function settled(id: string) {
  for (let i = 0; i < 100; i++) {
    const hit = (await list()).flatMap((c) => c.interviews).find((x) => x.id === id);
    if (hit.digest === "digested" || hit.digest === "failed") return hit;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("never settled");
}

test("admin routes need a sign-in", async () => {
  const stranger = browser();
  for (const [m, u] of [["GET", "/api/admin/clients"], ["POST", "/api/admin/interviews"], ["GET", `/api/admin/interviews/${randomUUID()}/audio`], ["POST", `/api/admin/clients/${randomUUID()}/password`], ["POST", "/api/admin/facts"]] as const) {
    assert.equal((await stranger(m, u, m === "POST" ? {} : undefined)).status, 401, u);
  }
  assert.equal((await stranger("POST", "/api/admin/sign-in", { email: "admin@example.com", password: "wrong" })).json.triesLeft, 4);
  assert.equal((await admin("POST", "/api/admin/sign-in", { email: "admin@example.com", password: "right-password" })).json.ok, true);
});

const first = interview();
const second = interview({ title: "Enough salt", elder: "Grandma Ruth", html: RUTH, facts: "Ruth was born in 1946.\nJoseph was born in 1941." });
let faith: any;
const family = browser();

test("a new client gets a link, a password and a digested interview", async () => {
  const saved = await add({ ...first, person: { name: "Faith", email: "Faith@Example.com" } } as never);
  assert.equal(saved.created, true);
  assert.equal((await settled(first.id)).digest, "digested");
  faith = (await list())[0];
  assert.match(faith.link, /^http:\/\/user\.test\/i\/[2-9a-z]{12}$/);
  assert.match(faith.password, /^[a-z]+-[a-z]+-\d{4}$/);
  assert.equal(faith.interviews[0].audio.stored, true);
  assert.deepEqual(faith.interviews[0].audio.peaks, [0.5, 1]);
  assert.equal(service.docs[0]!.email, "faith@example.com");
  assert.match(service.docs[0]!.text, /^Interviewer: How did you start\? Grandpa Joseph: I was nineteen\./);
});

test("the same email can't be used twice", async () => {
  const res = await admin("POST", "/api/admin/interviews", { ...interview(), person: { name: "B", email: "faith@example.com" } });
  assert.equal(res.status, 409);
});

test("every new document carries all the family's facts, once", async () => {
  await add({ ...second, clientId: faith.id } as never);
  await settled(second.id);
  assert.equal(service.docs[1]!.facts, "Joseph was born in 1941.\nRuth was born in 1946.");
});

test("unsafe markup never reaches the document", async () => {
  const bad = interview({ html: `<p onclick="x()">Hi <img src=x onerror=alert(1)><script>alert(1)</script><span data-t="1">there</span></p>` });
  await admin("POST", "/api/admin/interviews", { ...bad, clientId: faith.id });
  const { html } = (await admin("GET", `/api/admin/interviews/${bad.id}`)).json;
  assert.equal(html, `<p>Hi <span data-t="1">there</span></p>`);
  const mine = await (async () => (await admin("GET", "/api/admin/clients")).json.clients[0].interviews.find((i: any) => i.id === bad.id))();
  assert.equal(mine.digest, "waiting");
});

test("first sign-in: first-time password, then their own", async () => {
  const slug = faith.link.split("/").pop();
  assert.deepEqual((await family("GET", `/api/links/${slug}`)).json, { name: "Faith", firstTime: true, lockedUntil: 0 });
  assert.equal((await family("GET", "/api/links/nope")).status, 404);
  const step = await family("POST", "/api/sign-in", { who: slug, password: ` ${faith.password.toUpperCase()} ` });
  assert.equal(step.json.next, "signup");
  assert.equal((await family("GET", "/api/me")).status, 401, "the first-time password alone opens nothing");
  assert.equal((await family("POST", "/api/sign-up", { name: "Faith M", password: faith.password })).status, 400);
  assert.equal((await family("POST", "/api/sign-up", { name: "Faith M", password: "my own password" })).json.name, "Faith M");
  assert.equal((await family("GET", "/api/me")).json.email, "faith@example.com");
  const now = (await list())[0];
  assert.equal(now.password, null);
  assert.equal(now.signedUp, true);
  assert.equal((await browser()("POST", "/api/sign-in", { who: slug, password: faith.password })).json.reason, "old-password");
});

test("the family sees its own finished interviews, and nobody else does", async () => {
  const { interviews } = (await family("GET", "/api/me/interviews")).json;
  assert.deepEqual(interviews.map((i: any) => i.id).sort(), [first.id, second.id].sort());
  assert.match((await family("GET", `/api/me/interviews/${first.id}`)).json.html, /data-t="3"/);

  const other = interview();
  await add({ ...other, person: { name: "Brian", email: "brian@example.com" } } as never);
  await settled(other.id);
  assert.equal((await family("GET", `/api/me/interviews/${other.id}`)).status, 404);
  assert.equal((await family("GET", `/api/me/interviews/${other.id}/audio`)).status, 404);
  assert.equal((await family("GET", "/api/admin/clients")).status, 401);
  assert.equal((await browser()("GET", `/api/me/interviews/${first.id}/audio`)).status, 401);
});

test("recordings can be played from any point", async () => {
  const whole = await family("GET", `/api/me/interviews/${first.id}/audio`);
  assert.equal(whole.res.body, AUDIO.toString());
  const part = await family("GET", `/api/me/interviews/${first.id}/audio`, undefined, { range: "bytes=4-" });
  assert.equal(part.status, 206);
  assert.equal(part.res.body, "456789");
  assert.equal(part.res.headers["content-range"], "bytes 4-9/10");
  assert.equal((await family("GET", `/api/me/interviews/${first.id}/audio`, undefined, { range: "bytes=99-" })).status, 416);
});

test("an answer comes with the elder's words and the moment they said them", async () => {
  const { json } = await family("POST", "/api/me/ask", { question: "How did Joseph get hired by the railway?" });
  assert.match(json.text, /Joseph was born in 1941\.\nRuth was born in 1946\./, "uses the newest document's facts");
  assert.equal(service.asked.at(-1)!.filename, `${second.id}.docx`);
  assert.equal(json.passages.length, 1, "unrelated sources are dropped");
  const [p] = json.passages;
  assert.equal(p.interviewId, first.id);
  assert.equal(p.elder, "Grandpa Joseph");
  assert.equal(p.start, 3);
  assert.equal(p.end, 12, "stops at the end of the recording");
  assert.equal(p.hasAudio, true);
  assert.match(p.words.map((w: any) => w[0]).join(" "), /^I was nineteen\./);
});

test("a short follow-up carries the question before it", async () => {
  await family("POST", "/api/me/ask", { question: "Tell me more", previous: "How does Ruth cook maize?" });
  assert.equal(service.asked.at(-1)!.question, "How does Ruth cook maize? Tell me more");
});

test("a failed digest says so and can be tried again", async () => {
  service.fail = true;
  const body = interview({ title: "Third" });
  await add({ ...body, clientId: faith.id } as never);
  const failed = await settled(body.id);
  assert.equal(failed.digest, "failed");
  assert.equal(failed.digestError, "Broken on purpose");
  assert.equal((await family("POST", "/api/me/ask", { question: "Railway?" })).status, 424);
  service.fail = false;
  await admin("POST", `/api/admin/interviews/${body.id}/digest`);
  assert.equal((await settled(body.id)).digest, "digested");
});

test("works without a recording", async () => {
  const body = interview({ title: "No audio" });
  await add({ ...body, clientId: faith.id } as never, false);
  assert.equal((await settled(body.id)).audio.stored, false);
  assert.equal((await family("GET", `/api/me/interviews/${body.id}/audio`)).status, 404);
});

test("a new first-time password replaces the old one and signs them out", async () => {
  const { password } = (await admin("POST", `/api/admin/clients/${faith.id}/password`, {})).json;
  assert.equal((await family("GET", "/api/me")).status, 401);
  assert.equal((await family("POST", "/api/sign-in", { who: "faith@example.com", password: "my own password" })).json.reason, "wrong");
  assert.equal((await family("POST", "/api/sign-in", { who: "faith@example.com", password })).json.next, "signup");
});

test("five wrong passwords lock the account, known or not", async () => {
  for (const who of ["brian@example.com", "nobody@example.com"]) {
    const b = browser();
    for (let i = 4; i > 0; i--) assert.equal((await b("POST", "/api/sign-in", { who, password: "x" })).json.triesLeft, i);
    assert.equal((await b("POST", "/api/sign-in", { who, password: "x" })).json.reason, "locked");
    assert.equal((await b("POST", "/api/sign-in", { who, password: "x" })).json.reason, "locked");
  }
});

test("facts can come from a Word or text file", async () => {
  const { digestDocx, paragraphs } = await import("../src/transcript.ts");
  const docx = await digestDocx(paragraphs("<p>Ruth has seven grandchildren.</p>"), ["One"]);
  const type = { "content-type": "application/octet-stream" };
  assert.match((await admin("POST", "/api/admin/facts", docx, type)).json.text, /Ruth has seven grandchildren\./);
  assert.equal((await admin("POST", "/api/admin/facts", Buffer.from("A\r\n\r\nB"), type)).json.text, "A\nB");
  assert.equal((await admin("POST", "/api/admin/facts", Buffer.from([0xff, 0xfe, 0, 1]), type)).status, 400);
});
