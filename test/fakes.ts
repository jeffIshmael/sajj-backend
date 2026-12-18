import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import mammoth from "mammoth";

async function read(req: IncomingMessage) {
  const parts: Buffer[] = [];
  for await (const c of req) parts.push(c as Buffer);
  return Buffer.concat(parts);
}

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

/** Behaves the way the real service did when it was tried: facts from one file, temporary source names. */
export async function fakeModal() {
  const docs: { email: string; name: string; text: string; facts: string }[] = [];
  const asked: { email: string; question: string; filename?: string }[] = [];
  const state = { docs, asked, fail: false };
  const server = await listen(async (req, res) => {
    const body = await read(req);
    const send = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (state.fail) return send(500, { status: "error", detail: "Broken on purpose" });
    if (req.url === "/digest") {
      const form = await new Response(body, { headers: { "content-type": req.headers["content-type"]! } }).formData();
      const file = form.get("file") as File;
      const buffer = Buffer.from(await file.arrayBuffer());
      const html = (await mammoth.convertToHtml({ buffer })).value;
      const [, rest = ""] = html.split("<h1>Text</h1>");
      const [text = "", tail = ""] = rest.split("<h1>Facts</h1>");
      const strip = (h: string) => h.replace(/<\/p>/g, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").trim();
      docs.push({ email: String(form.get("email")), name: file.name, text: strip(text).replace(/\s+/g, " "), facts: strip(tail.split("<h1>Questions</h1>")[0]!) });
      return send(200, { status: "ok", chunks: 1, stored_as: "x" });
    }
    const q = JSON.parse(body.toString()) as (typeof asked)[number];
    asked.push(q);
    const mine = docs.filter((d) => d.email === q.email);
    if (!mine.length) return send(404, { detail: "No document found for this email." });
    const facts = (mine.find((d) => d.name === q.filename) ?? mine[0]!).facts;
    const words = q.question.toLowerCase().match(/[a-z]{4,}/g) ?? [];
    const results = mine.map((d) => ({ rerank_score: words.some((w) => d.text.toLowerCase().includes(w)) ? 5 : -10, text: d.text, metadata: { source_file: "tmpabc.docx" } }));
    send(200, { llm_response: `Facts: ${facts}`, fact_used: facts, results });
  });
  return Object.assign(state, server);
}

/** The few Supabase Storage endpoints the backend uses. */
export async function fakeSupabase() {
  const files = new Map<string, Buffer>();
  const state = { files, bucket: null as null | { public: boolean } };
  const server = await listen(async (req, res) => {
    const body = await read(req);
    const path = req.url!.replace("/storage/v1", "");
    const send = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const signed = path.includes("token=");
    if (!signed && req.headers.authorization !== "Bearer service") return send(401, {});
    if (path === "/bucket") return (state.bucket = JSON.parse(body.toString())), send(200, {});
    if (path.startsWith("/bucket/")) return state.bucket ? send(200, state.bucket) : send(404, {});
    if (req.method === "POST" && path.startsWith("/object/upload/sign/")) return send(200, { url: `${path}?token=up` });
    if (req.method === "PUT" && signed) return files.set(path.split("?")[0]!.replace("/object/upload/sign/", ""), body), send(200, {});
    if (path.startsWith("/object/info/")) return send(files.has(path.replace("/object/info/", "")) ? 200 : 404, {});
    if (req.method === "POST" && path.startsWith("/object/sign/")) return send(200, { signedURL: `${path}?token=play` });
    send(404, {});
  });
  return Object.assign(state, server);
}
