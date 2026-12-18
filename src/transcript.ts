import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { HTMLElement, NodeType, parse, type Node } from "node-html-parser";
import sanitizeHtml from "sanitize-html";

/** [word, start time in seconds, or null for words the admin typed in] */
export type Word = [text: string, at: number | null];
export type Para = { tag: string; speaker: string; words: Word[]; runs: { text: string; bold: boolean; italic: boolean; underline: boolean }[] };

/** Only what the editor produces survives. The result is shown as HTML in both apps. */
export const cleanHtml = (html: string) =>
  sanitizeHtml(html, {
    allowedTags: ["p", "div", "h2", "h3", "strong", "b", "em", "i", "u", "ul", "ol", "li", "br", "span"],
    allowedAttributes: { span: ["data-t"], "*": ["style"] },
    allowedStyles: { "*": { "text-align": [/^(left|right|center)$/] } },
  });

const BLOCK = new Set(["P", "DIV", "H2", "H3", "LI"]);

export function paragraphs(html: string): Para[] {
  const out: Para[] = [];
  let open: Para | null = null;
  const start = (tag: string) => out.push((open = { tag, speaker: "", words: [], runs: [] }));
  const walk = (node: Node, f: { bold: boolean; italic: boolean; underline: boolean }, at: number | null) => {
    if (node.nodeType === NodeType.TEXT_NODE) {
      const text = node.text.replace(/\s+/g, " ");
      if (!text.trim() && !open?.runs.length) return;
      if (!open) start("P");
      open!.runs.push({ text, ...f });
      // Only the first word of a timed span has a time of its own.
      text.trim().split(" ").filter(Boolean).forEach((w, i) => open!.words.push([w, i ? null : at]));
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName ?? "";
    if (tag === "BR") return void open?.runs.push({ text: " ", ...f });
    const block = BLOCK.has(tag);
    if (block) start(tag);
    const t = node.getAttribute("data-t");
    const next = { bold: f.bold || tag === "B" || tag === "STRONG", italic: f.italic || tag === "I" || tag === "EM", underline: f.underline || tag === "U" };
    for (const child of node.childNodes) walk(child, next, t !== undefined && Number.isFinite(Number(t)) ? Number(t) : at);
    if (block || tag === "UL" || tag === "OL") open = null;
  };
  walk(parse(html), { bold: false, italic: false, underline: false }, null);
  for (const p of out) {
    // "Grandma Ruth: ..." in bold at the start of a paragraph says who is talking.
    const bold = p.runs[0]?.bold ? p.runs[0].text.trim() : "";
    if (/^.{1,60}:$/.test(bold)) {
      p.speaker = bold.slice(0, -1);
      p.words = p.words.slice(bold.split(" ").length);
    }
  }
  return out.filter((p) => p.words.length);
}

export const plainText = (paras: Para[]) => paras.map((p) => p.words.map(([w]) => w).join(" ")).join("\n");

/**
 * The document the Modal service reads: "Text", "Facts" and "Questions" as top headings.
 * Every paragraph needs a named style, or its parser stops with an error.
 */
export function digestDocx(paras: Para[], facts: string[]) {
  const top = (text: string) => new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun(text)] });
  const plain = (text: string) => new Paragraph({ style: "Normal", children: [new TextRun(text)] });
  const body = paras.map((p) => {
    const children = p.runs.map((r) => new TextRun({ text: r.text, bold: r.bold, italics: r.italic, underline: r.underline ? {} : undefined }));
    // The editor's own headings sit one level down, so they can't be mistaken for "Facts".
    return p.tag === "H2" || p.tag === "H3"
      ? new Paragraph({ heading: HeadingLevel.HEADING_2, children })
      : new Paragraph({ style: "Normal", alignment: AlignmentType.LEFT, children });
  });
  const doc = new Document({
    styles: { paragraphStyles: [{ id: "Normal", name: "Normal", quickFormat: true }] },
    sections: [{ children: [top("Text"), ...body, top("Facts"), ...(facts.length ? facts : ["No facts recorded."]).map(plain), top("Questions"), plain("None recorded.")] }],
  });
  return Packer.toBuffer(doc);
}

/* From an answer's source text back to the moment in the recording. */

const token = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const COMMON = new Set("a about all an and any are as at be been but by did do for from get go had has have he her him his how i if in into is it its me my no not of on or our she so some that the their them then there they this to up us was we were what when where which who why will with would you your interview grandma grandpa according".split(" "));
const MAX_WORDS = 60;

export type Passage = { interviewId: string; title: string; elder: string; start: number | null; end: number | null; words: Word[] };

export function findPassage(
  source: string,
  about: string,
  archive: { id: string; title: string; elder: string; duration: number; paras: Para[] }[],
): Passage | null {
  const wanted = source.split(/\s+/).map(token).filter(Boolean);
  if (!wanted.length) return null;
  const key = wanted.slice(0, 10);
  for (const item of archive) {
    // The same words the document was built from, speaker labels included, each pointing back to its paragraph.
    const flat: { t: string; para: number }[] = [];
    item.paras.forEach((p, para) => {
      for (const w of [...p.speaker.split(" "), ...p.words.map(([w]) => w)]) if (token(w)) flat.push({ t: token(w), para });
    });
    const from = flat.findIndex((_, i) => key.every((k, j) => flat[i + j]?.t === k));
    if (from < 0) continue;
    const to = Math.min(flat.length, from + wanted.length) - 1;
    const topic = new Set(about.split(/\s+/).map(token).filter((t) => t.length > 2 && !COMMON.has(t)));
    const score = (words: Word[]) => new Set(words.map(([w]) => token(w)).filter((t) => topic.has(t))).size;
    const range = item.paras.slice(flat[from]!.para, flat[to]!.para + 1);
    const answers = range.filter((p) => !/^interviewer$/i.test(p.speaker));
    const pool = answers.length ? answers : range;
    const best = pool.reduce((a, b) => (score(b.words) > score(a.words) ? b : a));
    const words = trim(best.words, score);
    const last = best.words.indexOf(words.at(-1)!);
    const start = words.find(([, at]) => at !== null)?.[1] ?? null;
    const following = [...best.words.slice(last + 1), ...item.paras.slice(item.paras.indexOf(best) + 1).flatMap((p) => p.words)].find(([, at]) => at !== null)?.[1];
    const lastTimed = words.findLast(([, at]) => at !== null)?.[1];
    // Stop at the next word, but don't play a long silence after the last one.
    const end = start === null ? null : Math.min(following ?? item.duration, (lastTimed ?? start) + 2);
    return { interviewId: item.id, title: item.title, elder: best.speaker && !/^interviewer$/i.test(best.speaker) ? best.speaker : item.elder, start, end, words };
  }
  return null;
}

/** Long answers are cut to the run of whole sentences that says most about the question. */
function trim(words: Word[], score: (w: Word[]) => number): Word[] {
  if (words.length <= MAX_WORDS) return words;
  const starts = [0, ...words.flatMap(([w], i) => (/[.?!]["”’]?$/.test(w) && i + 1 < words.length ? [i + 1] : []))];
  let best = words.slice(0, MAX_WORDS);
  let top = -1;
  for (const s of starts) {
    const ends = [...starts.filter((e) => e > s), words.length].filter((e) => e - s <= MAX_WORDS);
    const piece = words.slice(s, ends.at(-1) ?? s + MAX_WORDS);
    if (score(piece) > top) [best, top] = [piece, score(piece)];
  }
  return best;
}
