import { config } from "./config.js";

/** The partner service: files documents for search, and answers questions about them. */
export type QueryResult = { llm_response: string; results?: { rerank_score: number; text: string }[] };

async function call(path: string, init: RequestInit, ms: number) {
  if (!config.modalUrl) throw new Error("MODAL_URL is not set.");
  const headers = new Headers(init.headers);
  if (config.modalKey) headers.set("x-api-key", config.modalKey);
  const res = await fetch(config.modalUrl + path, { ...init, headers, signal: AbortSignal.timeout(ms) });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!res.ok) {
    const detail = (body as { detail?: unknown } | undefined)?.detail;
    throw Object.assign(new Error(typeof detail === "string" ? detail : `The answer service replied with ${res.status}.`), { status: res.status });
  }
  return body;
}

export async function digest(email: string, fileName: string, docx: Uint8Array<ArrayBuffer>) {
  const form = new FormData();
  form.append("email", email);
  form.append("file", new Blob([docx], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), fileName);
  const body = (await call("/digest", { method: "POST", body: form }, 5 * 60_000)) as { status?: string; detail?: string } | undefined;
  if (body?.status !== "ok") throw new Error(body?.detail ?? "The answer service didn't confirm the document.");
}

/** `fileName` decides which document's facts are used, so it should always be the newest one. */
export async function query(email: string, question: string, fileName: string) {
  const body = (await call("/query", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, question, filename: fileName }) }, 90_000)) as QueryResult | undefined;
  if (typeof body?.llm_response !== "string") throw new Error("The answer service sent an empty answer.");
  return body;
}
