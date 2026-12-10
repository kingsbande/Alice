# Alice — Permanent Memory: plan

Status: **phases 1 and 2 implemented** — Upstash Redis, transcript restore, facts via explicit commands and the Settings panel. Passive extraction (phase 3) and reusing the store for the daily caps (phase 4) are not built.

> Implementation notes: the store is called over Upstash's REST API with `fetch` rather than through `@upstash/redis` (same reason Tavily is called directly: one POST, nothing to install). `DELETE` with an unknown fact id returns `404`. A Redis write is only treated as successful when it is acknowledged, and a failed manual add puts the typed text back in the field.

## Where Alice stands today

| Thing | Where it lives now | Survives reload? | Survives another browser? |
| --- | --- | --- | --- |
| Conversation (`history`) | Plain JS variable in [app.js](../app.js#L23), capped at 10 turns | No | No |
| Name preference | `localStorage.aliceUserName` | Yes | No |
| Voice, view mode | `localStorage` | Yes | No |
| Access code | `sessionStorage` | Tab only (re-prompted) | No |
| Search / weather cache | Module-level `Map` in [api/chat.js](../api/chat.js#L41) | No (cold start) | No |

So Alice has **no memory at all** beyond the current tab: reload the page and she
forgets the conversation; come back tomorrow and she does not know the user's
city, their work, or that they already explained something twice.

## What "permanent memory" means here — two separate layers

1. **Conversation continuity** — reopen Alice and the thread is still there.
   Cheap, mechanical, no model involvement.
2. **Long-term facts** — a short, curated list of things worth remembering
   ("lives in Blantyre", "prefers short answers", "sister is Grace").
   Injected into the system prompt on every request.

They are deliberately independent: transcripts are big and disposable, facts are
small and curated. Mixing them is how assistants end up with a 40k-token prompt
and a bill.

## Non-goals

- Multi-user accounts / real identity. Alice has one shared `ALICE_ACCESS_CODE`
  (`lib/auth.js`); memory is scoped to a **device id**, not a login.
- Semantic/vector recall. With ≤ 40 facts, a plain list in the prompt beats
  embeddings on cost, latency and debuggability.
- Remembering email bodies, tokens, or anything from the PC helper. Memory is
  plain text the user can read and delete.

## Architecture

```
browser                         Vercel function                 storage
──────────────────────────────  ──────────────────────────────  ────────────
deviceId (localStorage)  ─────► api/memory.js   ──────────────► Upstash Redis
history (hydrated on load) ◄───  GET  /api/memory              (REST, free tier)
                                 PUT  transcript
"remember that …"        ─────►  POST fact
                                 DELETE fact / all
history ──────────────────────►  api/chat.js ── facts ──► system prompt
```

### Identity: a device id, not the access code

- On first run the browser creates `crypto.randomUUID()` and stores it as
  `localStorage.aliceDeviceId`.
- **Never derive keys from the access code** (wrong on so many levels: it is
  shared, it rotates, and it is a secret that would then end up in a Redis key).
- Every memory route reuses `checkAccess(req)` and the device id is validated as
  a UUID; all keys are built server-side from it. A caller cannot read another
  device's bucket without both the access code *and* that device's UUID.
- Honest limitation, documented in the README: this is a personal single-user
  app. Device-scoped memory is not an account system; anyone holding the access
  code and the UUID can read that memory.

### Storage: Upstash Redis (recommended)

- `@upstash/redis`, `Redis.fromEnv()` → `UPSTASH_REDIS_REST_URL` /
  `UPSTASH_REDIS_REST_TOKEN`. HTTP-only, so it works from serverless with no
  connection pooling, 10k commands/day free, and it is the same store that fixes
  the two "best-effort" daily caps in [api/speak.js](../api/speak.js#L15) and
  [api/send-email.js](../api/send-email.js#L32) later for free.
- Keys:
  - `alice:v1:{scope}:facts` — Redis set of facts, one JSON object per member
  - `alice:v1:{scope}:migrated:{deviceId}` — `1` once a device's old facts joined the shared bucket
  - `alice:v1:{deviceId}:transcript` — JSON array of `{role, content, at}` (always per device)
- Scope: `SPECTRA_MEMORY_ID` when that variable is set (facts shared by every
  device), otherwise the device id (facts per browser, the original behaviour).
  Chosen in `resolveScope()` on the server; the client never sends it.
- `lib/memory.js` is the only file that knows about Redis:
  `getFacts`, `addFact`, `deleteFact`, `clearFacts`, `getTranscript`,
  `saveTranscript`, and `isAvailable()`. Everything else calls that.

### Graceful degradation (same pattern as Exa → Tavily)

If `UPSTASH_REDIS_REST_URL`/`TOKEN` are unset or Redis errors:
- `api/memory.js` answers `{ available: false }` with HTTP 200.
- The browser keeps transcript + facts in `localStorage` instead, so reload still
  restores the chat in that browser.
- Chat never fails because of memory. The status bar says "Memory is local to this
  browser" once, not every turn.

## Data model

```js
// fact
{ id: "uuid", text: "Lives in Blantyre, Malawi", createdAt: 1732…, source: "user" | "auto" }
// transcript entry
{ role: "user" | "assistant", content: "…", at: 1732… }
```

Limits (enforced server-side, mirrored in the UI):

| Field | Limit | Why |
| --- | --- | --- |
| facts per device | 40 | keeps the injected block under ~800 chars |
| fact length | 240 chars | one sentence, speakable |
| transcript entries | 60 (≈30 turns) | reload fidelity without a huge prompt |
| content length | 2000 chars (existing `MAX_CHARS`) | unchanged |

## Extraction — how facts get in

Three routes, in order of trust:

1. **Explicit, deterministic (primary).** In `handleMessage` (app.js) a small
   regex catches "remember that …", "remember I …", "forget that …",
   "what do you remember". Handled client-side → `POST/DELETE /api/memory`, with
   a spoken confirmation ("Noted."). Zero LLM cost, zero misfires, instant.
2. **Passive, batched (opt-in).** After every 4th user turn, the client sends the
   last exchange to `POST /api/memory/extract`; the server makes one tiny
   completion (same provider chain, `max_tokens: 120`) asking for 0–2 durable
   facts as strict JSON, drops anything already known or containing an email
   address/number that looks like a secret, and writes them. Capped at 40 facts,
   so the model is told to merge rather than append.
3. **Settings panel edit.** Users can add, edit and delete any fact by hand, so a
   bad auto-extraction is one click from gone.

Facts are injected, not paraphrased:

> Things you know about the user (from earlier conversations). Use them naturally
> when relevant; never recite the list, and do not mention that you keep notes.
> — Lives in Blantyre, Malawi. — Works nights. — Prefers metric units.

## Change list (files)

| File | Change |
| --- | --- |
| `lib/memory.js` | **new** — Redis wrapper + limits + sanitising, `isAvailable()` |
| `api/memory.js` | **new** — `GET` (facts + transcript), `POST` (fact), `DELETE` (fact id / `?all=1`), `PUT` (transcript); all behind `checkAccess` |
| `api/chat.js` | `buildSystemPrompt(userName, includePcAction, facts)` appends the facts block; handler reads facts (single Redis `GET`, ~15 ms, `Promise.all` with the search decision); empty-search/fact read failure never blocks a reply |
| `app.js` | `deviceId` helper; hydrate transcript + facts after the access gate resolves, re-render lines without animating; debounced `PUT` transcript after each turn; "remember/forget" handling in `handleMessage`; `new-chat` clears transcript only; optional extraction every 4th turn |
| `index.html` | Memory section in the Settings popover: fact list with delete buttons, "Forget everything", local-only badge |
| `styles.css` | Styles for that list (reuses existing popover tokens) |
| `.env.example` | `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (empty) |
| `README.md` | Memory section: what is stored, where, how to wipe it, the device-scoped caveat |
| `package.json` | `@upstash/redis` pinned exactly, like `exa-js` |

## Failure modes to design against

- **Redis down** → chat still answers; transcript falls back to localStorage; one
  status-bar note, no repeated errors.
- **Extraction returns junk** → validated (string, ≤ 240 chars, no URLs/emails),
  deduped case-insensitively; nothing is written on parse failure.
- **Prompt bloat** → hard caps above; facts only, never whole transcripts, in the
  system prompt.
- **Cross-device surprise** → a fact added on the laptop *does* appear on the
  phone (same access code, different device id → no). Be explicit in the UI: the
  memory panel says which device's memory it is showing.
- **Clear vs forget** → "New conversation" clears the transcript; facts survive
  until the user forgets them. Both actions are separately labelled.

## Phases

1. **Storage + transcript restore** (the visible half). `_memory.js`,
   `api/memory.js`, device id, hydrate, debounced save, local-only fallback.
   Ship-able on its own and testable without any model cost.
2. **Facts: explicit commands + injection.** "remember that…", "forget…",
   system-prompt block, Settings panel.
3. **Passive extraction** behind a Settings toggle (off by default), batched.
4. **Reuse the store for the daily caps** in `speak.js` / `send-email.js` —
   same wrapper, `INCR` + `EXPIRE`, turning two best-effort limits into real ones.

## How it gets verified

- `node --check` on every touched file.
- Handler harness (same style as the Exa/Tavily one, outside the repo): memory
  routes 401 without the key; facts round-trip; two device ids do not see each
  other; caps enforced at 40 facts / 240 chars; Redis unset → `available:false`
  and chat still replies; Redis error → same.
- Browser pass against a local mock API: reload restores the thread; "remember
  that I live in Blantyre" persists across reload and reaches the provider
  request payload; "forget everything" empties both the panel and the payload;
  clear-chat keeps facts.
- Quota measurement: log prompt size before/after facts injection on a 40-fact
  device; must stay under ~900 extra characters.

## Decisions (settled)

1. **Backend** — Upstash Redis.
2. **Scope of phase 1** — transcript restore and facts together.
3. **Passive extraction** — explicit commands only for now; phase 3 stays unbuilt
   until the explicit path has been lived with.
