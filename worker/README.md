# Tadwin — Cloudflare Worker

The production version of Tadwin: a Telegram bot that appends study material to Notion as a single
collapsible entry. Runs on **Cloudflare Workers Free** — no VPS, no credit card, nothing to keep running.

## How it differs from the Python version

| | Python (legacy) | This Worker |
|---|---|---|
| Telegram mode | long polling | **webhook** |
| Session store | in-memory dict | **Durable Object** (SQLite) |
| AI | 9router / OpenAI-compatible | **Gemini** (OpenAI-compatible endpoint) |
| Audio extraction from video | ffmpeg | none — video is uploaded as `audio/mp4` |

Everything else matches: link → material (text or `.txt`) → audio → image → `/done`, one `heading_1`
toggle per entry, order **audio → image → text**, `>` lines become `quote`, Arabic and harakat preserved.

## Commands

| Command | Aliases | What it does |
|---|---|---|
| `/start` | — | Welcome message and instructions |
| `/browse [link]` | `/jelajah`, `/sections`, `/daftar`, `/pages`, `/halaman` | Browse a page: entries, child pages, or its own content |
| `/search <keyword>` | `/cari` | Search sections and pages (title + content) |
| `/add [text]` | `/tambah` | Start a new entry (guided title); inline text sets title directly |
| `/status` | — | Show the current session |
| `/done` | `/selesai` | Preview and build the entry in Notion (requires active `/add`) |
| `/cancel` | `/batal` | Clear the current session |
| `/clearchat` | `/bersihkan` | Delete tracked bot messages in this chat |
| `/help` | — | Show help |

Before `/add`, material/files/links are rejected. `/done` requires an active `/add` flow.

`/setup/<WEBHOOK_SECRET>` registers both the webhook and this command menu in one POST.

## Browsing a page

`/browse` reads the session page, or `/browse <link>` any page, and shows whatever it contains:

1. its toggle-heading entries, if it has any;
2. otherwise its child pages, so deeper levels stay reachable;
3. otherwise the page's own content (audio, image, then HTML text).

Entries and child pages are rendered as an inline keyboard, 8 per page; `««` / `◀ Prev` / `Next ▶` / `»»`
edit that same message. Repeated taps on the same page are ignored. A page with both kinds shows its
entries first plus a `Pages (n)` button that switches the same message to the child pages (`Sections (n)`
switches back); the switch row is omitted when a page has only one kind.

Tapping an entry deletes the list message, then fetches that toggle's children and sends them to
Telegram in Notion order: audio as a playable file, image as a photo with its caption, tables/Mermaid
rendered as PNG images (via Kroki, with text fallback), and text as Telegram HTML (bold, italic, code,
strike, links, quotes, lists, headings preserved). Tapping a child page deletes the list, makes it the
session page, and browses it with the same order. `/done` afterwards appends to the page opened last.

After a pick the bot sends **Back** and **Home** buttons: **Back** re-opens the list you came from
(or the previous level), **Home** jumps to the page you first browsed. At the home page only **Back**
is shown, to re-open the current list.

Quote blocks are rendered as a single `<blockquote>` including their nested children — Notion stores
the translation inside the quote block, not next to it.

The webhook must receive `callback_query` updates for the buttons to work — `/setup` sets
`allowed_updates: ["message", "callback_query"]`. Re-run `/setup` after upgrading from an older
version, otherwise taps are silently dropped.

Notion returns signed media URLs that expire after about an hour; they are used immediately and never
stored. If a URL has expired, the bot sends the link as text instead. Tables and Mermaid charts are
rendered to PNG via the public Kroki service (content is sent to Kroki); on failure, the bot falls back
to text/code.

## Preview before /done

`/done` shows a preview (title, material, audio/image, block summary, format reference, snippet).
Buttons: **Send**, **Edit title**, **Edit material**, **Ringkas (AI)/Raw (tanpa AI)**, **Cancel**.

AI mode produces a structured, concise study summary in the original topic order rather than a
verbatim transcript: verbose explanations, narration, and repetition are condensed into clear
`bulleted_list_item` points (or `numbered_list_item` for ordered steps) grouped under matching
`heading_2`/`heading_3`/`heading_4` headings, with one fitting emoji per section heading. A closing
**Pelajaran Penting** section is added when the material has no conclusion of its own. Greetings and
boilerplate are dropped while core rulings, definitions, and conditions stay intact. Arabic is never
transliterated into Latin.

Dalil (ayat, hadith, athar, scholarly quote) are kept in full — Arabic verbatim including harakat
**and** its translation, in or right after the same `quote` block, shaped as a bold `📖 Hadits …` header,
the Arabic, the italic translation, and the takhrij in bold brackets. The Arabic preservation guard
strips boilerplate lines and honorifics first and judges Arabic per line: a substantial line (≥15 letters)
must keep at least half of its word runs, so a dropped hadith or ayat is never excused as minor drift.
Existing toggle entries on the page are used as a format reference; a page without any still works
(default structure, no hard block).

Header shows `[Ringkas (AI)]`, `[Raw (tanpa AI)]`, or `[Fallback (AI gagal: ...)]`. Check AI with
`GET /aistatus/<WEBHOOK_SECRET>`. The previewed blocks are stored in the session and reused by
**Send**, so confirming never calls the AI a second time; editing the title or material discards them.

The AI call retries transient upstream failures (`429`, `5xx`, timeout) with backoff and, if the
primary model keeps failing, switches to `AI_FALLBACK_MODEL` (default `gemini-3.5-flash`). Gemini
frequently returns `503 high demand` for a single model while another is healthy, so the fallback
is what keeps `/done` from dropping to raw text. Requests use `response_format: json_object` and
retry without it if a proxy rejects that field.

Rejected AI output gets one corrective retry with a reason-specific instruction (`too_short`,
`ai_parse`/`ai_empty`, `arabic_dropped`) before falling back to the local parser. The Arabic and
length checks ignore the boilerplate the prompt tells the model to drop (salam, basmalah,
"amma ba'du", closing doa, the entry title), so dropping noise is not mistaken for dropping dalil.

Timing is budgeted from the moment the update arrives: each attempt gets 11 s (13 s for long
material) — the first attempt may be capped lower to reserve room for the fallback model — one
`formatMaterial()` call at most 20 s, and the whole AI flow at most 22 s, reduced further by however
long the update has already taken so `/done` still finishes inside the Worker's ~30 s window.

## Clearing the chat

`/clearchat` (alias `/bersihkan`) deletes tracked bot messages in this chat. Telegram only allows a
bot to delete its own messages, and only within 48 hours; older/untracked messages may be skipped.
Your own messages cannot be deleted by the bot in a private chat.

Every other user action (message, command, button tap) auto-clears tracked bot messages first. That
cleanup is time-boxed — 2.5 s before `/done` or **Send**, 5 s otherwise — and deletes in batches of 5
in parallel, so a long chat history cannot eat the window the actual action needs.

## What you need

- A Cloudflare account (free).
- A Telegram bot token from [@BotFather](https://t.me/BotFather).
- A Notion integration token; the target page must be shared with that integration.
- A Gemini API key from [aistudio.google.com/apikey](https://aistudio.google.com/apikey).

## Monitoring

- **Logs**: `npx wrangler tail` (real-time) or Cloudflare Dashboard → Workers → `tadwin` → Logs.
- **Read-only guests**: if `OWNER_CHAT_ID` is set, only that user can add/edit entries. Others can browse and read (audio/image/text) but cannot submit material or run `/done`/`/title`.

## Setup

```bash
cd worker
npm install
npx wrangler login
```

Copy `.dev.vars.example` to `.dev.vars` and fill in every value, then upload them in one request:

```bash
npx wrangler secret bulk .dev.vars
npm run deploy
```

Or set secrets one at a time:

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put NOTION_TOKEN
npx wrangler secret put AI_API_KEY
npx wrangler secret put AI_BASE_URL      # https://generativelanguage.googleapis.com/v1beta/openai
npx wrangler secret put AI_MODEL         # see "Choosing a model"
npx wrangler secret put AI_FALLBACK_MODEL # optional; used when AI_MODEL is overloaded (503)
npx wrangler secret put WEBHOOK_SECRET   # any random string
```

Optional:

```bash
npx wrangler secret put NOTION_VERSION    # default: 2026-03-11
npx wrangler secret put ALLOWED_CHAT_IDS  # e.g. 123456789,987654321
```

After `npm run deploy`, wrangler prints the URL, for example
`https://tadwin.<subdomain>.workers.dev`.

Register the webhook once (open in a browser or use curl):

```bash
curl -X POST "https://tadwin.<subdomain>.workers.dev/setup/<WEBHOOK_SECRET>"
```

A successful response contains `{"url":"...","result":true}`. Then send `/start` to the bot.

> Telegram stores the webhook URL on its side; it changes only when `/setup` is called. If you rename the
> Worker in `wrangler.toml`, deploy under a different name, or recreate it, the webhook keeps pointing
> at the old URL and the bot appears frozen — re-run `/setup` and check
> `getWebhookInfo` (the URL must match the Worker you just deployed).

> Use a dedicated bot token. If another program polls the same bot, webhook and long polling will fight
> over updates and messages will go missing.

## Updating after a code change

```bash
npm run typecheck   # optional
npm run deploy
```

The URL, secrets, Durable Object, and webhook stay the same. Useful commands:

```bash
npx wrangler tail tadwin          # live logs
npx wrangler deployments list         # version history
npx wrangler rollback                 # revert to the previous version
```

## Choosing a model

Gemini model IDs rotate. List the ones available to your key:

```bash
curl -s -H "Authorization: Bearer $AI_API_KEY" \
  https://generativelanguage.googleapis.com/v1beta/openai/models
```

`GET /aistatus/<WEBHOOK_SECRET>` only reports which model the Worker is currently using and whether the
last probe worked; it does not list models.

Pick a chat-capable `id` (without the `models/` prefix) and set it:

```bash
npx wrangler secret put AI_MODEL
npx wrangler secret put AI_FALLBACK_MODEL   # optional; default gemini-3.5-flash
```

`AI_FALLBACK_MODEL` is only used when the primary model fails with an overload/5xx/timeout after
retrying. Keep it on a different model family from `AI_MODEL` so one capacity spike cannot take both
down.

Common IDs: `gemini-3.5-flash-lite` (default), `gemini-3.5-flash`, `gemini-3.1-flash-lite`.
`gemini-2.5-flash-lite` is retired for new keys and returns 404.

## Formatting

Formatting never depends on how Telegram renders text:

1. **Formatted Telegram messages** — bold/italic/code/link/quote arrive as Telegram `entities`; the bot
   converts them to Markdown.
2. **Markdown material** — Gemini output, `.md` files, or pasted text is parsed into Notion blocks.

Supported: `**bold**`, `*italic*`, `` `code` ``, `~~strike~~`, `[link](url)`, `# heading`, `> quote`,
`-`/`1.` lists, `---`, fenced code, and Markdown tables (stored as code blocks so columns stay aligned).
Block types also include `code`. When a block already has an explicit type, stray list/quote markers at
the start of its text (`-`, `1.`, `>`) are stripped so bullets are not duplicated.

If the AI call fails or times out, the local Markdown parser takes over, so entries still land formatted.

## Limits

- **Notion Free: 5 MB per file.** Long recordings are rejected; the bot explains why.
- **Telegram Bot API: 20 MB per download.** Larger files cannot be fetched at all.
- **`ctx.waitUntil()` ≈ 30 s** after the response. The AI flow is capped at 22 s (and shrinks by the
  time already spent on the update); media uploads run in parallel.
- **10 ms CPU per request** (Free plan). Network calls are not counted, but very large text parsing can
  approach the limit — split huge material across files.
- **100,000 requests/day per account**, shared by all your Workers. A personal bot stays far below that.

Accepted audio content types: `audio/mpeg`, `audio/mp4`, `audio/aac`, `audio/wav`, `audio/ogg`,
`audio/webm`. MIME strings that Telegram sends but Notion rejects (such as `audio/m4a`) are normalized,
and the filename extension is aligned with the content type. Formats Notion cannot accept (`flac`,
`amr`, `3gp`) are refused with a clear message.

## Structure

```
src/
  index.ts     webhook router + Telegram handlers
  telegram.ts  Bot API (sendMessage, getFile, setWebhook)
  notion.ts    toggle examples, File Upload API, append entry
  ai.ts        Gemini call + fallback
  markdown.ts  Markdown / Telegram entities → Notion blocks and annotations
  format.ts    page id, audio MIME, text decoding, block mapping
  session.ts   Durable Object session store
  env.ts       environment types
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| No reply at all | Webhook not registered - POST `/setup/<WEBHOOK_SECRET>`. Also check you are messaging the right bot. |
| `Unauthorized` from `/setup` | Wrong or malformed `TELEGRAM_BOT_TOKEN`; re-upload secrets. |
| `Failed to resolve host` | Telegram could not resolve the worker hostname — try a different Worker name. |
| `409 Conflict` | Another program is polling the same bot token; stop it. |
| Audio upload rejected | Notion accepts only the six content types above and needs the matching extension. |
| `page not found` | The Notion page is not shared with the integration. |
| Image shows as file | Telegram rejected photo dimensions; bot falls back to document. If it keeps happening, check the source table/mermaid. |
