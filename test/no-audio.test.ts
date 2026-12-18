import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { fakeModal } from "./fakes.ts";

const service = await fakeModal();
Object.assign(process.env, { DATABASE_URL: "", ADMIN_EMAIL: "a@example.com", ADMIN_PASSWORD: "pw", APP_SECRET: "s", MODAL_URL: service.url, SUPABASE_URL: "", KEEP_AUDIO: "False" });
const { openDb } = await import("../src/db.ts");
const { buildApp } = await import("../src/app.ts");
const { db, close } = await openDb("", "memory://");
const app = await buildApp(db);
after(async () => {
  await app.close();
  await close();
  service.close();
});

test("with KEEP_AUDIO off, no recording is asked for or stored, and the family is told it's coming", async () => {
  const cookies: Record<string, string> = {};
  const call = async (method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
    const res = await app.inject({ method, url, cookies, ...(payload ? { payload } : {}) });
    for (const c of res.cookies) cookies[c.name] = c.value;
    return res;
  };
  await call("POST", "/api/admin/sign-in", { email: "a@example.com", password: "pw" });
  assert.equal((await call("GET", "/api/admin/me")).json().keepAudio, false);
  const id = randomUUID();
  const saved = await call("POST", "/api/admin/interviews", {
    id, title: "T", elder: "Ruth", recordedOn: "2026-12-01", html: `<p><span data-t="1">Salt</span> goes in last.</p>`, facts: "",
    audio: { fileName: "big.wav", duration: 9000, peaks: null }, person: { name: "Faith", email: "f@example.com" },
  });
  assert.equal(saved.json().uploadTo, null);
  const upload = await app.inject({ method: "PUT", url: `/api/admin/interviews/${id}/audio`, cookies, headers: { "content-type": "audio/mpeg" }, payload: Buffer.from("x") });
  assert.equal(upload.statusCode, 409);
  await call("POST", `/api/admin/interviews/${id}/digest`, {});
  let client: any;
  for (let i = 0; i < 100 && client?.interviews[0].digest !== "digested"; i++) {
    await new Promise((r) => setTimeout(r, 20));
    client = (await call("GET", "/api/admin/clients")).json().clients[0];
  }
  assert.equal(client.interviews[0].digest, "digested");
  await call("POST", "/api/sign-in", { who: "f@example.com", password: client.password });
  await call("POST", "/api/sign-up", { name: "Faith", password: "long enough" });
  const mine = (await call("GET", "/api/me/interviews")).json();
  assert.equal(mine.audioSoon, true);
  assert.equal(mine.interviews[0].audio.stored, false);
  const answer = (await call("POST", "/api/me/ask", { question: "When does the salt go in?" })).json();
  assert.equal(answer.passages[0].hasAudio, false);
});
