import type { Env } from "./env";
import type { Block } from "./format";
import { inlineRichText, richTextToHtml } from "./markdown";

const API = "https://api.notion.com/v1";
const MAX_CHILDREN = 100;

type Json = Record<string, unknown>;

function baseHeaders(env: Env): Record<string, string> {
  return {
    Authorization: `Bearer ${env.NOTION_TOKEN}`,
    "Notion-Version": env.NOTION_VERSION ?? "2026-03-11",
  };
}

async function notion(
  env: Env,
  path: string,
  init: RequestInit = {},
): Promise<Json> {
  const MAX_RETRIES = 2;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const resp = await fetch(`${API}${path}`, {
      ...init,
      headers: { ...baseHeaders(env), ...((init.headers as Record<string, string>) ?? {}) },
    });
    if (resp.ok) return (await resp.json()) as Json;

    const body = await resp.text();
    if (resp.status === 429 && attempt < MAX_RETRIES) {
      let wait = 1;
      try {
        const parsed = JSON.parse(body) as { additional_data?: { retry_after?: string | number } };
        const ra = parsed?.additional_data?.retry_after;
        if (ra !== undefined) wait = Math.max(1, Number(ra));
      } catch {
        const m = body.match(/retry_after["']?\s*:\s*"?(\d+)/);
        if (m) wait = Math.max(1, Number(m[1]));
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 5) * 1000));
      continue;
    }
    throw new Error(`Notion API error ${resp.status}: ${body.slice(0, 500)}`);
  }
  throw new Error("Notion API error: failed after retry");
}

function plain(block: Json): string {
  const type = block.type as string | undefined;
  const obj = type ? (block[type] as Json | undefined) : undefined;
  const parts = Array.isArray(obj?.rich_text) ? (obj!.rich_text as Json[]) : [];
  return parts.map((part) => (part.plain_text as string) ?? "").join("");
}

export async function getChildren(env: Env, blockId: string): Promise<Json[]> {
  const out: Json[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams({ page_size: "100" });
    if (cursor) query.set("start_cursor", cursor);
    const data = await notion(env, `/blocks/${blockId}/children?${query.toString()}`);
    out.push(...((data.results as Json[]) ?? []));
    if (!data.has_more) break;
    cursor = (data.next_cursor as string) ?? null;
    if (!cursor) break;
  }
  return out;
}

const TYPE_TAG: Record<string, string> = {
  heading_1: "h1",
  heading_2: "h2",
  heading_3: "h3",
  heading_4: "h4",
  paragraph: "para",
  quote: "quote",
  bulleted_list_item: "bullet",
  numbered_list_item: "num",
  code: "code",
  divider: "divider",
  callout: "callout",
};

/** One block per line, tagged with its type, so the model can copy the shape. */
async function typedLines(
  env: Env,
  blocks: Json[],
  depth: number,
  out: string[],
): Promise<void> {
  let seen = 0;
  for (const block of blocks) {
    if (seen++ > 40 || out.join("\n").length > 700) return;
    const type = block.type as string | undefined;
    if (!type || type === "child_page") continue;
    if (type === "divider") {
      out.push("[divider]");
      continue;
    }
    const text = plain(block).trim().replace(/\s+/g, " ");
    if (text) out.push(`[${TYPE_TAG[type] ?? type}] ${text.slice(0, 160)}`);
    const recurse = ["quote", "callout", "toggle"].includes(type) || type.startsWith("heading");
    if (block.has_children && recurse && depth < 1) {
      await typedLines(env, await getChildren(env, block.id as string), depth + 1, out);
    }
  }
}

/**
 * Real entries from this page, rendered as typed skeletons. Toggle headings are
 * the usual entry shape; a page that stores entries as child pages is sampled
 * the same way, so the model always has the page's own house style.
 */
export async function collectFormatExamples(
  env: Env,
  pageId: string,
  max = 3,
): Promise<string[]> {
  const children = await getChildren(env, pageId);

  const toggleCandidates = children
    .filter((block) => {
      const type = block.type as string | undefined;
      if (!type || !["heading_1", "heading_2", "heading_3"].includes(type)) return false;
      const obj = block[type] as Json | undefined;
      return Boolean(obj?.is_toggleable && block.has_children);
    })
    .slice(0, max);

  if (toggleCandidates.length) {
    const built = await Promise.all(
      toggleCandidates.map(async (block) => {
        const type = block.type as string;
        const lines = [`[${TYPE_TAG[type]}] ${plain(block).trim()}`];
        await typedLines(env, await getChildren(env, block.id as string), 0, lines);
        return lines.length > 1 ? lines.join("\n") : null;
      }),
    );
    const examples = built.filter((item): item is string => item !== null);
    if (examples.length) return examples;
  }

  const pageCandidates = children
    .filter((block) => block.type === "child_page")
    .slice(0, max);

  const builtPages = await Promise.all(
    pageCandidates.map(async (block) => {
      const title = ((block.child_page as Json)?.title as string) ?? "Untitled";
      const lines = [`[page] ${title}`];
      await typedLines(env, await getChildren(env, block.id as string), 0, lines);
      return lines.length > 1 ? lines.join("\n") : null;
    }),
  );
  return builtPages.filter((item): item is string => item !== null);
}

export interface SectionRef {
  id: string;
  title: string;
}

export interface PageRef {
  id: string;
  title: string;
}

/** Toggle headings on a page, in document order — the readable "sections". */
export async function listSections(
  env: Env,
  pageId: string,
  max = 200,
): Promise<SectionRef[]> {
  return (await listPageContent(env, pageId, max)).sections;
}

/** Child pages of a page, in document order. */
export async function listPages(
  env: Env,
  pageId: string,
  max = 200,
): Promise<PageRef[]> {
  return (await listPageContent(env, pageId, max)).pages;
}

/** One pass over a page's children: toggle headings and child pages together. */
export async function listPageContent(
  env: Env,
  pageId: string,
  max = 200,
): Promise<{ sections: SectionRef[]; pages: PageRef[] }> {
  const sections: SectionRef[] = [];
  const pages: PageRef[] = [];

  for (const block of await getChildren(env, pageId)) {
    if (sections.length >= max && pages.length >= max) break;

    if (block.type === "child_page") {
      if (pages.length >= max) continue;
      const obj = block.child_page as Json | undefined;
      pages.push({
        id: block.id as string,
        title: ((obj?.title as string) ?? "").trim() || "Untitled",
      });
      continue;
    }

    const type = block.type as string | undefined;
    if (!type || !["heading_1", "heading_2", "heading_3"].includes(type)) continue;
    const obj = block[type] as Json | undefined;
    if (!obj?.is_toggleable) continue;
    if (sections.length >= max) continue;
    sections.push({
      id: block.id as string,
      title: plain(block).trim() || "Untitled",
    });
  }

  return { sections, pages };
}

export interface SectionImage {
  url?: string | null;
  bytes?: ArrayBuffer;
  name?: string;
  caption: string;
}

export type ContentItem =
  | { kind: "html"; html: string[] }
  | { kind: "audio"; audio: { url: string | null; caption: string } }
  | { kind: "image"; image: SectionImage };

export interface SectionContent {
  items: ContentItem[];
}

function fileUrl(obj: Json | undefined): string | null {
  const file = obj?.file as Json | undefined;
  if (typeof file?.url === "string") return file.url;
  const external = obj?.external as Json | undefined;
  if (typeof external?.url === "string") return external.url;
  return null;
}

/** Children of one toggle, split into media and ready-to-send HTML blocks. */
export async function getSectionContent(
  env: Env,
  sectionId: string,
): Promise<SectionContent> {
  const children = await getChildren(env, sectionId);
  const items: ContentItem[] = [];
  await renderBlocks(env, children, 0, items, false);
  return { items };
}

/** Notion nests translations and sub-points inside quote blocks; do not lose them. */
const MAX_DEPTH = 5;

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function richTextPlain(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items.map((item) => String((item as Json)?.plain_text ?? ((item as Json)?.text as Json | undefined)?.content ?? "")).join("");
}

async function krokiPng(type: string, source: string): Promise<ArrayBuffer> {
  const resp = await fetch(`https://kroki.io/${type}/png`, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: source,
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Kroki ${type} error ${resp.status}: ${body.slice(0, 200)}`);
  }
  return await resp.arrayBuffer();
}

async function getTableMatrix(env: Env, block: Json, children: Json[]): Promise<string[][]> {
  let rows = children.filter((c) => c.type === "table_row");
  if (!rows.length && block.has_children) {
    rows = (await getChildren(env, block.id as string)).filter((c) => c.type === "table_row");
  }
  return rows.map((row) => {
    const obj = (row.table_row as Json | undefined) ?? {};
    const cells = Array.isArray(obj.cells) ? (obj.cells as unknown[]) : [];
    return cells.map((cell) => richTextPlain(cell).replace(/\s+/g, " ").trim());
  });
}

function renderTableText(matrix: string[][]): string {
  const colCount = Math.max(0, ...matrix.map((r) => r.length));
  if (colCount === 0) return "[table]";
  const widths = Array.from({ length: colCount }, (_, i) =>
    Math.min(24, Math.max(3, ...matrix.map((r) => (r[i] ?? "").length))),
  );
  const fmt = (row: string[]) =>
    "| " + widths.map((w, i) => {
      const cell = row[i] ?? "";
      const trimmed = cell.length > w ? cell.slice(0, w - 1) + "…" : cell;
      return trimmed.padEnd(w, " ");
    }).join(" | ") + " |";
  const sep = "|-" + widths.map((w) => "-".repeat(w)).join("-|-") + "-|";
  const lines = matrix.map((row, idx) => (idx === 1 ? [sep, fmt(row)] : [fmt(row)])).flat();
  if (matrix.length > 1 && !lines.includes(sep)) lines.splice(1, 0, sep);
  return `<pre>${escapeHtmlText(lines.join("\n"))}</pre>`;
}

function renderTableDot(matrix: string[][]): string {
  const colCount = Math.max(0, ...matrix.map((r) => r.length));
  if (colCount === 0) return 'digraph T { node [shape=plaintext]; T [label="empty"]; }';

  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const wrap = (s: string, max = 28): string => {
    const text = s.trim();
    if (!text) return " ";
    const words = text.split(/\s+/);
    const lines: string[] = [];
    let cur = "";
    for (const w of words) {
      const next = cur ? cur + " " + w : w;
      if (next.length > max && cur) {
        lines.push(esc(cur));
        cur = w;
      } else {
        cur = next;
      }
    }
    if (cur) lines.push(esc(cur));
    return lines.join("<BR/>");
  };

  const rows = matrix
    .map((row, ri) => {
      const cells = Array.from({ length: colCount }, (_, i) => {
        const val = wrap(row[i] ?? "");
        return ri === 0 ? `<TD><B>${val}</B></TD>` : `<TD>${val}</TD>`;
      }).join("");
      return `<TR>${cells}</TR>`;
    })
    .join("\n      ");

  return `digraph T {
  graph [bgcolor="white" pad="0.2"];
  node [shape=plaintext fontname="Helvetica"];
  T [label=<
    <TABLE BORDER="0" CELLBORDER="1" CELLSPACING="0" CELLPADDING="6" BGCOLOR="white">
      ${rows}
    </TABLE>
  >];
}`;
}

async function renderBlocks(
  env: Env,
  blocks: Json[],
  depth: number,
  items: ContentItem[] | null,
  inQuote = false,
): Promise<string[]> {
  const collected: { lines: string[]; isList: boolean }[] = [];
  let number = 0;

  const flushHtml = () => {
    if (!items || collected.length === 0) return;
    const out: string[] = [];
    for (let i = 0; i < collected.length; i++) {
      if (i > 0 && !collected[i].isList) out.push("");
      out.push(...collected[i].lines);
    }
    if (out.length) items.push({ kind: "html", html: out });
    collected.length = 0;
  };

  for (const block of blocks) {
    const type = block.type as string | undefined;
    if (!type) continue;

    if (type === "numbered_list_item") {
      number += 1;
    } else {
      number = 0;
    }

    const res = await blockLines(env, block, depth, items, number, inQuote);
    if (res.media) {
      if (items && !inQuote) {
        flushHtml();
        items.push(res.media);
      }
      // In nested/quote context, media can't be sent inline; blockLines should have provided fallback lines.
      if (res.lines.length) {
        const isList = res.lines[0].startsWith("• ") || /^\d+\.\s/.test(res.lines[0]);
        collected.push({ lines: res.lines, isList });
      }
      continue;
    }

    if (res.lines.length === 0) continue;
    const isList = res.lines[0].startsWith("• ") || /^\d+\.\s/.test(res.lines[0]);
    collected.push({ lines: res.lines, isList });
  }

  flushHtml();

  const out: string[] = [];
  for (let i = 0; i < collected.length; i++) {
    if (i > 0 && !collected[i].isList) out.push("");
    out.push(...collected[i].lines);
  }
  return out;
}

async function blockLines(
  env: Env,
  block: Json,
  depth: number,
  items: ContentItem[] | null,
  number: number,
  inQuote: boolean,
): Promise<{ lines: string[]; media?: ContentItem }> {
  const type = block.type as string | undefined;
  if (!type) return { lines: [] };
  const obj = (block[type] as Json | undefined) ?? {};

  if (type === "audio") {
    return { lines: [], media: { kind: "audio", audio: { url: fileUrl(obj), caption: richTextToHtml(obj.caption) } } };
  }
  if (type === "image") {
    return { lines: [], media: { kind: "image", image: { url: fileUrl(obj), caption: richTextToHtml(obj.caption) } } };
  }

  const children =
    block.has_children && depth < MAX_DEPTH
      ? await getChildren(env, block.id as string)
      : [];

  if (type === "divider") return { lines: ["———"] };

  if (type === "quote") {
    const lines: string[] = [];
    const own = richTextToHtml(obj.rich_text).trim();
    if (own) lines.push(own);
    lines.push(...(await renderBlocks(env, children, depth + 1, null, true)));
    if (!lines.length) return { lines: [] };
    // Nested quotes stay inside the outer one: Telegram cannot nest blockquotes.
    return { lines: inQuote ? lines : [`<blockquote>${lines.join("\n")}</blockquote>`] };
  }

  if (type === "table") {
    const matrix = await getTableMatrix(env, block, children);
    if (matrix.length === 0) return { lines: ["[table]"] };
    if (items && !inQuote) {
      try {
        const png = await krokiPng("graphviz", renderTableDot(matrix));
        return { lines: [], media: { kind: "image", image: { bytes: png, name: "table.png", caption: "" } } };
      } catch (error) {
        console.error("table render failed", error);
      }
    }
    return { lines: [renderTableText(matrix)] };
  }

  if (type === "column_list" || type === "column") {
    if (!children.length) return { lines: [] };
    return { lines: await renderBlocks(env, children, depth + 1, inQuote ? null : items, inQuote) };
  }

  if (type === "equation") {
    const expr = String(obj.expression ?? "").trim();
    return { lines: expr ? [`<pre>${escapeHtmlText(expr)}</pre>`] : [] };
  }

  const inner = richTextToHtml(obj.rich_text);
  const lines: string[] = [];

  if (inner.trim()) {
    if (type === "heading_1" || type === "heading_2" || type === "heading_3" || type === "heading_4") {
      lines.push(`<b>${inner}</b>`);
    } else if (type === "bulleted_list_item") {
      lines.push(`• ${inner}`);
    } else if (type === "numbered_list_item") {
      lines.push(`${number}. ${inner}`);
    } else if (type === "to_do") {
      const checked = obj.checked ? "☑" : "☐";
      lines.push(`${checked} ${inner}`);
    } else if (type === "callout") {
      const icon = (obj.icon as Json | undefined)?.emoji;
      lines.push(icon ? `${String(icon)} ${inner}` : inner);
    } else if (type === "code") {
      const lang = String(obj.language ?? "").toLowerCase();
      const codeText = richTextPlain(obj.rich_text);
      if (lang === "mermaid" && codeText.trim() && items && !inQuote) {
        try {
          const png = await krokiPng("mermaid", codeText);
          return { lines: [], media: { kind: "image", image: { bytes: png, name: "mermaid.png", caption: "Mermaid chart" } } };
        } catch (error) {
          console.error("mermaid render failed", error);
          lines.push(`<b>Mermaid chart</b>\n<pre>${escapeHtmlText(codeText)}</pre>`);
        }
      } else {
        lines.push(`<pre>${escapeHtmlText(codeText)}</pre>`);
      }
    } else if (type === "toggle") {
      lines.push(`▸ ${inner}`);
    } else {
      lines.push(inner);
    }
  } else if (type === "code") {
    const codeText = richTextPlain(obj.rich_text);
    if (codeText.trim()) {
      const lang = String(obj.language ?? "").toLowerCase();
      if (lang === "mermaid" && items && !inQuote) {
        try {
          const png = await krokiPng("mermaid", codeText);
          return { lines: [], media: { kind: "image", image: { bytes: png, name: "mermaid.png", caption: "Mermaid chart" } } };
        } catch (error) {
          console.error("mermaid render failed", error);
          lines.push(`<b>Mermaid chart</b>\n<pre>${escapeHtmlText(codeText)}</pre>`);
        }
      } else {
        lines.push(`<pre>${escapeHtmlText(codeText)}</pre>`);
      }
    }
  }

  if (children.length) {
    const sub = await renderBlocks(env, children, depth + 1, inQuote ? null : items, inQuote);
    for (const line of sub) lines.push(inQuote ? line : `  ${line}`);
  }

  return { lines };
}

/** Upload a file through the File Upload API; returns the file_upload id. */
export async function uploadFile(
  env: Env,
  filename: string,
  contentType: string,
  bytes: ArrayBuffer,
): Promise<string> {
  const init = await notion(env, "/file_uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename, content_type: contentType }),
  });
  const uploadId = init.id as string;

  const form = new FormData();
  form.append("file", new Blob([bytes], { type: contentType }), filename);

  const resp = await fetch(`${API}/file_uploads/${uploadId}/send`, {
    method: "POST",
    headers: baseHeaders(env),
    body: form,
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Notion upload error ${resp.status}: ${body.slice(0, 500)}`);
  }
  return uploadId;
}

async function appendChildren(
  env: Env,
  blockId: string,
  children: Block[],
): Promise<void> {
  for (let i = 0; i < children.length; i += MAX_CHILDREN) {
    const chunk = children.slice(i, i + MAX_CHILDREN);
    await notion(env, `/blocks/${blockId}/children`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ children: chunk }),
    });
  }
}

/** Create one heading_1 toggle (audio -> image -> text); returns the block id. */
export async function appendEntry(
  env: Env,
  pageId: string,
  title: string,
  audioUploadId: string | null,
  imageUploadId: string | null,
  imageCaption: string,
  textBlocks: Block[],
): Promise<string> {
  const media: Block[] = [];

  if (audioUploadId) {
    media.push({
      object: "block",
      type: "audio",
      audio: { type: "file_upload", file_upload: { id: audioUploadId } },
    });
  }

  if (imageUploadId) {
    const image: Json = {
      type: "file_upload",
      file_upload: { id: imageUploadId },
    };
    if (imageCaption) image.caption = inlineRichText(imageCaption);
    media.push({ object: "block", type: "image", image });
  }

  const capacity = MAX_CHILDREN - media.length;
  const first = textBlocks.slice(0, capacity);
  const rest = textBlocks.slice(capacity);

  const heading = {
    object: "block",
    type: "heading_1",
    heading_1: {
      rich_text: inlineRichText(title),
      color: "default",
      is_toggleable: true,
      children: [...media, ...first],
    },
  };

  const resp = await notion(env, `/blocks/${pageId}/children`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ children: [heading] }),
  });

  const results = (resp.results as Json[]) ?? [];
  const headingId = results[0]?.id as string | undefined;
  if (!headingId) throw new Error("Notion did not return the new block id.");

  if (rest.length) await appendChildren(env, headingId, rest);
  return headingId;
}
