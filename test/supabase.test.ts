import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fakeSupabase } from "./fakes.ts";

const cloud = await fakeSupabase();
Object.assign(process.env, { SUPABASE_URL: `${cloud.url}/`, SUPABASE_SERVICE_KEY: "service", KEEP_AUDIO: "true" });
const { audioExists, playUrl, prepareStorage, uploadUrl } = await import("../src/storage.ts");
after(() => cloud.close());

test("recordings go straight to a private bucket and are played from a signed address", async () => {
  await prepareStorage();
  assert.equal(cloud.bucket!.public, false);
  assert.equal(await audioExists("abc"), false);
  const to = await uploadUrl("abc");
  assert.equal((await fetch(to!, { method: "PUT", body: "sound" })).status, 200);
  assert.equal(await audioExists("abc"), true);
  assert.match((await playUrl("abc"))!, /\/storage\/v1\/object\/sign\/interview-audio\/abc\?token=play$/);
});

test("refuses a public bucket", async () => {
  cloud.bucket = { public: true };
  await assert.rejects(prepareStorage(), /public/);
});
