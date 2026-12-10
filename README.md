# SPECTRA: free voice assistant

Browser voice (Web Speech API) + a serverless proxy that falls back across free LLM providers.

## Files
- `index.html`: the whole UI. Tap the orb to talk, or type.
- `api/chat.js`: Vercel serverless function. Tries Gemini, then Groq, then OpenRouter.
- `lib/persona.js`: the one persona prompt, the user-name rule, and the capability list that "what can you do?" is answered from.
- `lib/bible.js` + `api/bible.js`: scripture lookup by reference or topic, and the endpoint the live voice tool calls.
- `lib/study.js` + `api/look.js`: key-less word study — a dictionary definition, related words from Datamuse, and a Wikipedia summary. One function serves all three through `?action=define`, `?action=related` or `?action=wiki`.
- `lib/calendar.js` + `api/calendar.js`: the Google Calendar agenda, plus adding and deleting events the user confirms.
- `scripts/google-calendar-token.js`: one-time helper that turns a Google consent into `GOOGLE_CALENDAR_REFRESH_TOKEN`.
- `lib/places.js` + `api/places.js`: nearby businesses from the Apify Google Maps Scraper, and the endpoint the live voice tool calls.
- `lib/tools.js`: the tool registry — every tool, its schema, validation and wording in one place.
- `api/live-token.js`: mints a short-lived Live API token and locks the session's model, voice, instruction and tools on the server.
- `live.js` + `live-protocol.js` + `live-worklet.js`: the Live voice client — socket, 16 kHz microphone capture, 24 kHz playback, barge-in, and tool confirmation.
- `api/speak.js`: protected Fish Audio text-to-speech proxy with built-in voice fallback in the browser.
- `api/send-email.js`: sends a confirmed draft to a contact using Gmail SMTP.
- `api/memory.js` + `lib/memory.js`: durable conversation and remembered facts, stored in Upstash Redis.
- `lib/brief.js` + `api/brief.js`: the daily brief and timed reminders. One function serves both, because the free plan allows twelve.
- `lib/reminders.js`: reads "in 20 minutes", "at 4pm" and "tomorrow at 9", and stores reminders in a sorted set.
- `lib/redis.js` + `lib/mail.js`: the one Redis client and the one mailer that the brief, the reminders and email sending share.
- `pc-agent/`: optional Windows-only local helper for confirmed PC actions. It is excluded from Vercel deployments.

## Run it
1. Create free API keys with any of: Groq, Google AI Studio (Gemini), OpenRouter. One key is enough; more means more fallback.
2. Put the project in a Git repo and import it on Vercel (free Hobby plan), or run locally with `npx vercel dev`.
3. Add environment variables in Vercel (Project Settings, Environment Variables):
   - `ALICE_ACCESS_CODE` (required; the code SPECTRA asks you to enter)
   - `GROQ_API_KEY`
   - `GEMINI_API_KEY`
   - `OPENROUTER_API_KEY`
   - `EXA_API_KEY` (optional; enables web search for time-sensitive questions, used first)
   - `TAVILY_API_KEY` (optional; the fallback search provider when Exa is missing or fails)
   - `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (optional; enable permanent memory, reminders and the brief)
   - `SPECTRA_MEMORY_ID` (optional; one shared id so every device sees the same facts and reminders; leave it empty to keep each browser separate)
   - `CRON_SECRET` (required for the daily brief; a random string that Vercel sends with the cron call)
   - `BRIEF_EMAIL_TO` (optional; where the brief goes; empty means `SMTP_USER`)
   - `BRIEF_LOCATION` (optional; the town for the weather line; empty falls back to `PLACES_DEFAULT_LOCATION`)
   - `PHONE_CONTACTS_JSON` (contact names mapped to phone numbers, for example `{"mr banda":"+265999123456"}`; needed for calling)
  - `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`, `GOOGLE_CALENDAR_REFRESH_TOKEN` (optional; read-only calendar access), or `GOOGLE_CALENDAR_API_KEY` for a calendar that is public on the web
  - `APIFY_API_KEY` (optional; enables the nearby-places search, which is paid per place scraped)
   - `CONTACTS_JSON` (contact names mapped to email addresses, for example `{"mr banda":"banda@example.com"}`)
   - `SMTP_USER` (the Gmail address that sends the email)
   - `SMTP_APP_PASSWORD` (a Google app password, not your Google account password)
   - `MAX_EMAILS_PER_DAY` (optional; defaults to `10`)
   - `FISH_API_KEY` (optional; enables Fish Audio speech through the server proxy)
   - `FISH_MODEL` (optional; defaults to `s2.1-pro-free`)
   - `FISH_VOICE_ID` (optional; Fish Audio voice model/reference id)
   - `MAX_TTS_CHARS_PER_DAY` (optional; defaults to `20000` characters per serverless instance)
   - `GEMINI_LIVE_MODEL` (optional; defaults to `gemini-3.8-live`)
   - `GEMINI_LIVE_VOICE` (optional; defaults to `Kore`)
   - `GEMINI_LIVE_SEARCH` (optional; set to `true` to allow Google Search grounding in a live session)
   - `MAX_LIVE_SESSIONS_PER_DAY` (optional; defaults to `20` live sessions per serverless instance)
4. Redeploy, then open the site in Chrome or Edge.

Set `CONTACTS_JSON` in Vercel's environment-variable settings, not in Git. For local `vercel dev`, keep it and the other secrets in your ignored `.env` file and never commit that file. SPECTRA sends only to names in this contact map; it cannot read email. The model sees contact names, not the mapped email addresses.

To use Gmail SMTP, create a Google app password. Google requires 2-Step Verification to be enabled, and the option may be unavailable for some account types or security configurations. Follow Google's [current app-password instructions](https://support.google.com/accounts/answer/185833?hl=en). You can revoke the app password at any time from your Google Account's App Passwords page. Keep in mind that Google's guidance may change.

The daily email cap is best-effort: Vercel serverless instances do not share the in-memory counter. Use a durable shared database counter if you need a hard cap.

Web search runs in two situations, and neither needs a key beyond one of the search providers.

1. **Before the answer**, when the question looks time-sensitive ("latest", "still", "how much", a role holder, a score, a release). This keeps a search off timeless questions, which conserves free quota.
2. **After a "my information may be out of date" answer.** Any reply that hedges about SPECTRA's own stale knowledge — "my information may be out of date", "as of my last update", "I don't have real-time data", "I can't verify that" — is not shown to you. The server searches instead and asks the model again with the results, once. When a reply streams, its opening sentence is held back so a hedge is caught before it can be spoken; a caveat that only turns up after the first sentence arrives is replaced in place, cutting off the first attempt's audio. If the search comes back empty, or fails, the original answer is shown after all rather than nothing.

Exa is tried first through the official `exa-js` SDK, requesting highlights rather than whole pages so the snippets stay short enough to read aloud; if it has no key, returns nothing usable, or errors, Tavily answers instead. Results are cached for five minutes per question — a search is never repeated for the same wording — and an empty search is never cached so a brief outage doesn't stick. The `searched` field in the `/api/chat` response indicates whether results were used. Both providers' free allowances can change, so check your Exa and Tavily dashboards for current limits.

Weather questions use live observations and a three-day forecast from Open-Meteo instead of web-search snippets. SPECTRA asks for a city or town and country when the request doesn't include a location. No Open-Meteo API key is required.

## Phone calls
SPECTRA can hand a call to your phone, never make one itself. Ask it to "call Mr Banda": it resolves the name on the server, shows a card with the number, and only after you press **Call** (or say "yes") does your dialer open with the number ready. SPECTRA is not on the call and cannot speak or hang up.

Numbers live in `PHONE_CONTACTS_JSON` on the server and are handed to the browser only after you agree to the card, so the model never sees a number and cannot invent one. Names are matched ignoring case and extra spacing; a contact without a dialable number is never offered. On a desktop without a dialer nothing may happen when the card is confirmed — the number stays on the card so you can dial it yourself, and **Cancel** always just discards the card.

## Tools
Every tool SPECTRA can use is declared in one file, [lib/tools.js](./lib/tools.js): its JSON schema, when it is offered, how a proposal is validated, and what SPECTRA says about it. Adding a tool is one entry there plus, for a browser tool, one card in `app.js`.

Two kinds:

- **Answered on the server, no confirmation.** `calculate` evaluates arithmetic with a small parser — never `eval` — so sums, percentages, powers and parentheses are exact. `convert` handles length, mass, volume, speed, data, time and temperature (including the affine Celsius/Fahrenheit/Kelvin cases). Both answer in the same reply, with no card and no second model round trip.
- **Proposed by the model, run in the browser.** `set_timer` counts down in the open tab and announces itself when it ends (between 5 seconds and 3 hours, and it stops if you close the page). `draft_email` and `pc_action` appear as a confirmation card and run only after you press **Confirm** or say “yes”.

Only the tools that plausibly fit the message are offered on each turn, and only their instructions are added to the prompt; a plain question gets no tool schemas at all, so it streams as before. Nothing the model proposes is trusted: arithmetic is parsed, units must be compatible, text is length-limited and control characters are stripped, recipients must be contact names, and PC targets must exist in the helper's `actions.json`.

## PC control (optional, Windows)
PC control is off by default. To enable it, first run the local helper using the instructions in [pc-agent/README.md](./pc-agent/README.md), set the helper's exact SPECTRA site origin in `pc-agent/config.json`, then paste its pairing token and enable **PC control** in SPECTRA's Settings. The helper is not deployed to Vercel.

SPECTRA can propose only the apps, folders, configured site aliases, and controls listed in the helper's local `actions.json`. The `open_url` control can open any user-requested `http` or `https` URL in the default browser; SPECTRA normalizes a bare domain to HTTPS and shows the full URL on the confirmation card. A proposal appears as a confirmation card and is spoken aloud; it runs only after you press **Confirm** or clearly say “yes”. Shutdown and restart require an additional explicit confirmation: say “confirm shutdown” or “confirm restart”, or press the final, clearly labelled button. **Cancel** or “cancel” runs nothing. An email draft or a PC action is the only pending confirmation at a time.

The controls are open/close a configured app, open a configured folder or site, volume and media keys, brightness, microphone mute, lock, next window (Alt+Tab), close window (Alt+F4), show desktop (Win+D), **type text** into the focused window, **copy text** to the clipboard, paste, shut down, and restart. Typing and copying are the only actions that take text: at most 500 characters, real key presses with `SendKeys` metacharacters escaped, newlines and tabs sent as Enter and Tab. The exact text is shown on the confirmation card, is never written to the audit log, and never reaches SPECTRA's cloud API — the model only proposes it, and the browser sends it straight to the loopback helper after you confirm. Because typing goes wherever the cursor is, check which window is in front before confirming. Remove `type_text`, `clipboard_copy` or `clipboard_paste` from `controls` in `actions.json` if you would rather SPECTRA could not propose them.

The local helper binds to `127.0.0.1`, requires its bearer token for every request except the CORS preflight, and accepts only configured target keys and supported action names. The AI receives target names only: paths, configured site URLs, and the pairing token stay in the browser/local helper and are never sent to the cloud. A URL proposed for `open_url` is shown to you and must pass HTTP/HTTPS validation before the browser opens it. The helper does not run arbitrary shell commands or read files; window and media actions use only fixed hard-coded key combinations. Review `actions.json` carefully: each configured app grants SPECTRA permission to open or close it after confirmation, while each folder or site grants permission to open it. PC actions are rate-limited and recorded in the local audit log; arbitrary URL contents are not logged.

Chrome's Local Network Access permission is rolling out from Chrome 142. Because SPECTRA's deployed site connects to a loopback helper, Chrome may prompt you to allow that site to access the local network; allow it for PC control to work. This browser permission is separate from SPECTRA's confirmation card and the helper's token/CORS checks. See [Chrome's Local Network Access update](https://developer.chrome.com/blog/local-network-access).

## Bible verses
SPECTRA looks scripture up; it never recites it from memory. Ask for a reference — "read John 3:16", "Psalm 23", "Romans 8:28-30", "1 Corinthians 13:4-7" — and the passage is fetched server-side and quoted exactly. Ask for a topic — "what does the bible say about anxiety", "find a verse about hope" — and the top matching verses come back with their references.

Two free, key-less providers do the work in [lib/bible.js](./lib/bible.js): [bible-api.com](https://bible-api.com/) for passage text and [bolls.life](https://bolls.life/api/docs) for keyword search, both in the **World English Bible**, which is public domain, so the text is safe to read aloud and store. Every call has a six-second timeout, results are cached for five minutes, and failure is honest: if a provider is down or has nothing, SPECTRA says it could not retrieve the passage instead of filling the gap from memory. A verse reference is parsed and range-checked before it reaches the network, so a chapter or verse that cannot exist is refused rather than sent upstream; ordinary prose such as "I got the job 2 days ago" is never mistaken for scripture.

Live voice uses the same provider through the `bible_verse` tool, which returns the text to be read out; the model is told never to quote from memory and never to invent a reference. Neither provider promises uptime, so neither is a hard dependency: a reply is still produced when they fail, just without the quote.

## Word study
SPECTRA can explain a word and find others like it, without a key or an account. Ask "what does grace mean", "what does selah mean in the psalms", "synonyms for mercy" or "words related to hope" and the answer is built from a provider rather than the model's memory.

Three key-less services do the work in [lib/study.js](./lib/study.js): [dictionaryapi.dev](https://dictionaryapi.dev/) for definitions, parts of speech and examples; [Datamuse](https://www.datamuse.com/api/) for synonyms, antonyms and words with a similar meaning; and the [Wikipedia REST API](https://en.wikipedia.org/api/rest_v1/) for a short background summary. One route serves all three — `/api/look?action=define`, `?action=related` and `?action=wiki` — and each returns a `summary` field that the live voice tool speaks from. Rewrites in `vercel.json` keep the old `/api/define`, `/api/related` and `/api/wiki` paths working.

Every route is protected by the access code, answers only `POST`, and sends `Cache-Control: no-store`: a definition can be corrected upstream, and a stale one served from a cache would be presented as fresh. The service worker never touches `/api/` at all, so these calls are uncached in the browser too.

Nothing is trusted to the model: a word is cleaned and length-checked before it reaches the network, and SPECTRA quotes the returned text. If a provider is down or has nothing, it says it could not look the word up rather than inventing a meaning or a synonym list. Wikipedia is consulted only when the request names it or asks for background, so an ordinary "tell me about…" still gets a normal answer.

A question can be both a verse and a word. "What does propitiation mean in Romans 3:25" gets both: the passage is quoted from the Bible provider and the word is defined from the dictionary, with the definition placed after the verse so the model reads the word against the text it appears in. Asking for a verse alone still returns only the verse.

Live voice uses the same providers through `define_word`, `related_words` and `wiki_lookup`, declared in [api/live-token.js](./api/live-token.js) and answered in `app.js`.

## Calendar
Ask "what is on my calendar today", "am I free on Friday" or "do I have any meetings this week" and SPECTRA reads the agenda from [lib/calendar.js](./lib/calendar.js) and reads it back to you. Say "add lunch with Sam on Thursday at 1pm" or "cancel my dentist appointment" and it proposes the change on a card first; nothing is written until you press **Add event** or **Delete event**, or answer yes out loud in live voice. Moving an event is not supported, and SPECTRA says so rather than pretending.

A private calendar needs a one-time OAuth consent, and writing needs it too: an API key can never create or delete. Run the helper once:

```
node scripts/google-calendar-token.js --write
```

It reads `GOOGLE_CALENDAR_CLIENT_ID` and `GOOGLE_CALENDAR_CLIENT_SECRET` from your environment or asks for them, opens the Google consent page for the scope `https://www.googleapis.com/auth/calendar`, catches the redirect on `http://127.0.0.1:53682`, and saves the refresh token into `.env` (which is git-ignored). Create the client in Google Cloud as a **Desktop app** type, with the Google Calendar API enabled; loopback redirects are allowed for that type without registering the exact URI. If Google issues no refresh token, revoke the app at [myaccount.google.com/permissions](https://myaccount.google.com/permissions) and run it again.

`lib/calendar.js` exchanges the refresh token for a short-lived access token and reuses it until a minute before it expires. `GOOGLE_CALENDAR_API_KEY` remains a read-only fallback for a calendar that is public on the web, and when only a key is configured the write tools are not offered at all. `GOOGLE_CALENDAR_ID` picks the calendar (default `primary`) and `GOOGLE_CALENDAR_TIME_ZONE` sets the zone a day is measured in (default `Africa/Blantyre`).

A new event is checked field by field before it is written: the title, a real `YYYY-MM-DD` date, and either both times as `HH:MM` or neither (all day). A start with no end gets one hour, and an end that is not after the start is refused. The wall-clock time is written in the calendar's zone, so a misunderstanding about UTC cannot move an appointment. A delete acts on a real event id: the browser fetches that day's agenda, finds the single matching title, and only then enables the button — the id never travels through the model, and an ambiguous match is refused rather than guessed.

Day phrases are resolved on the server: "today", "tomorrow", "next Tuesday", "in 3 days", "this week", "this weekend", "12 December" and an ISO date all become a bounded start and end, and a written date that has already passed rolls to next year. A schedule question with no day in it ("what is my next appointment?") reads the coming week. The route is `/api/calendar`, answers only `POST`, needs the access code, and sends `Cache-Control: no-store` — a schedule from a minute ago is not the current one. Its body carries an `action`: `list` (the default), `create` or `delete`.

## Nearby places
Ask "find coffee shops near me in Blantyre" or "where can I buy hardware nearby" and SPECTRA runs the [Apify Google Maps Scraper](https://apify.com/compass/crawler-google-places) through [lib/places.js](./lib/places.js), then reads back the names, addresses, ratings and phone numbers it returned.

A run costs money per place, which shapes the module: at most ten places per search (five by default), a cleaned one-line search string, and a ten-minute in-memory cache so repeating the same question does not buy the same data twice. The actor is called synchronously, so there is no run to poll, and the request gives up after fifty seconds rather than hanging. `PLACES_DEFAULT_LOCATION` lets "near me" mean your town without saying it; with no location at all, SPECTRA asks which town rather than guessing an address. The route is `/api/places`, answers only `POST`, needs the access code, and sends `Cache-Control: no-store`.

Nothing is trusted to the model: the events and the listings are quoted into the prompt, and a provider failure produces an honest "I couldn't reach it" rather than an invented appointment or business. Calendar changes are proposed by a tool, re-validated in the browser, and only then sent to the route — the same two-step pattern as email. Live voice reaches the same code through `calendar_agenda`, `calendar_create`, `calendar_delete` and `find_places`, declared in [api/live-token.js](./api/live-token.js) only when the credentials are configured; the calendar writes additionally need the OAuth trio, and a spoken yes is routed through `confirm_pending`.

### Time limits
The Apify actor runs synchronously, so `api/places.js` needs longer than Vercel's 10-second default: [vercel.json](./vercel.json) sets `maxDuration` to 60 for it and 30 for `api/calendar.js` (a token exchange plus a calendar call). The internal timeouts sit inside those with room to answer: the actor is asked to finish in 40s and the request is abandoned at 50s; each Google call gives up at 8s. A test asserts both routes stay inside their configured limit.

## What SPECTRA can do
Ask "what can you do?" and SPECTRA answers from a capability list it is actually held to, not from the model's imagination. That list is built in [lib/persona.js](./lib/persona.js) by `capabilitiesBrief()`, which is appended to both the typed and the live system prompt: the base abilities (conversation, weather, arithmetic, unit conversion, timers, email drafts, memory, Bible verses and word study) are always named, while web search, sending email, calling and PC control appear only when this deployment has them configured. The prompt then forbids claiming anything that is not on the list, so the spoken offer cannot promise an action the code will refuse. Adding a capability means adding it to that list as well as to the tool registry, or SPECTRA simply won't mention it.

## Personality and settings
SPECTRA uses a calm, capable, quietly witty butler-like style: concise spoken replies, honest uncertainty, and rare dry humor. Open **Settings** to choose what SPECTRA calls you, and choose **Auto (Fish Audio, then built-in)** or **Built-in only** for speech. These preferences are stored in this browser's local storage. The browser voice picker selects the voice used by the built-in engine and for Fish Audio fallback.

For a Fish Audio voice, choose one from the [Fish Audio voice library](https://fish.audio/) and copy its model id into `FISH_VOICE_ID`. Only clone or use a voice you have permission to use. Fish Audio's free API access or free plan terms may change or be time-limited, and use may be limited to personal purposes; check Fish Audio's current pricing and terms before deploying. SPECTRA automatically uses the built-in browser voice when Fish Audio is unavailable or the free access ends. Replies are grouped into sentence-sized chunks of about 250 characters (never more than 600), with at most two Fish Audio requests in flight. Failed requests are retried twice before that chunk and the rest of the reply use the browser voice. Three consecutive failures trigger a 60-second Fish Audio cool-down; SPECTRA then tries Fish Audio again automatically. The TTS character cap is best-effort because serverless instances do not share memory; use a durable shared counter if you need a hard cap.

### Troubleshooting voice

In **Settings**, the voice status shows which engine spoke the most recent chunk. If a chunk falls back, open the browser console to see its error code and chunk number.

- `voice_rate_limited` (HTTP 429): Fish Audio is rate-limiting requests. SPECTRA retries twice, then uses the browser voice for the rest of that reply.
- `voice_limit` (HTTP 429): SPECTRA's configured daily character cap was reached. This is not a Fish Audio rate limit and is not retried.
- `voice_timeout` (HTTP 504): the Fish Audio request exceeded its timeout. SPECTRA retries twice before falling back.
- `voice_unavailable` (HTTP 502): Fish Audio returned another error or could not be reached. SPECTRA retries twice before falling back.

After retries fail, that chunk and the rest of its reply use the browser voice. Three consecutive Fish Audio failures start a 60-second cool-down; replies during the cool-down use the browser voice, and SPECTRA then tries Fish Audio again automatically. Fish Audio is not disabled permanently for the session.

## Memory
SPECTRA keeps two things: the recent conversation, so reopening the page restores the thread, and a short list of facts you asked it to remember. Say “remember that I live in Blantyre”, “forget that”, “what do you remember”, or “forget everything”. The **Memory** section of Settings lists every fact with its own **Forget** button, accepts new ones by hand, and clears the lot. A new conversation clears the chat, not the facts.

Memory needs an Upstash Redis database (the free tier is ample): create one at [console.upstash.com](https://console.upstash.com), open its **REST API** tab, and set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`. Without those variables SPECTRA keeps memory in this browser's local storage instead, and the panel says so — nothing breaks, the memory just does not leave that browser.

### Sharing facts across devices
By default the facts belong to one browser. Set `SPECTRA_MEMORY_ID` to a short id of your own (8-64 letters, digits, dashes or underscores, for example a UUID) and every device that uses the same access code reads and writes the same facts. The id is read on the server only, so no device can point at another bucket. Leave the variable empty and memory stays per browser, exactly as before.

The first time a device opens the app after you set the id, the facts it already had are copied into the shared list once and marked `migrated`; the copy is recorded in Redis, so opening the app again does not duplicate them. The conversation transcript is still per browser, so the laptop and the phone keep separate threads while sharing what SPECTRA remembers about you.

Facts are capped at 40 (240 characters each) and only those are sent to the model, as a short block in the system prompt; the whole transcript is never injected. The scope is the shared id when it is set, otherwise the access code plus a random id stored in this browser. This is not a real account: clearing site data starts a fresh transcript, and anyone with your access code could read the shared facts. The transcript keeps the recent conversation exactly as typed, so an address or number you type there is stored too; remembered facts are stricter and reject anything containing an email address or a URL. Nothing from email drafts or the PC helper is stored. Clearing site data removes the transcript, and **Forget everything** removes the facts.

## Daily brief and reminders
Two things run from one scheduled function, `api/brief.js`. Say or type "remind me at 4pm to call Mr Banda", "remind me in 20 minutes to stretch" or "remind me tomorrow at 9 to send the report", and the time is read on the server and stored. The **Reminders** section of Settings lists each one with its time and a **Remove** button; you can also add one there with a time picker. SPECTRA says when a reminder is due while the tab is open, and asks the browser for a notification. Reminders are shared when `SPECTRA_MEMORY_ID` is set, so the phone and the laptop see the same list.

The brief is a short email each morning: the date, the weather for `BRIEF_LOCATION`, the next 24 hours of calendar, and any reminders still waiting. It needs `SMTP_USER` and `SMTP_APP_PASSWORD` (see Email), plus the Upstash variables. It goes to `BRIEF_EMAIL_TO`, or to `SMTP_USER` when that is empty. No key is needed for the weather: it comes from Open-Meteo, the same free service the spoken forecast uses.

Vercel's free Hobby plan runs a cron only once a day, so [vercel.json](./vercel.json) asks for `0 4 * * *` — 06:00 in Blantyre — on `/api/brief`. Vercel sends `CRON_SECRET` as a bearer token, and the function refuses the call without it. To get reminder email at the right minute rather than each morning, point a free scheduler (for example a cron job service that can send an HTTP request) at `https://<your-site>/api/brief?cron=due` with `Authorization: Bearer <CRON_SECRET>` every few minutes. The app also claims what is due on load and every 60 seconds while it is open, and a claimed reminder is removed before it is shown, so it is delivered once. A reminder with no email set is still shown in the app.

Times are read in the calendar's zone (`GOOGLE_CALENDAR_TIME_ZONE`, default `Africa/Blantyre`). A bare hour takes the next reading ahead, so "at 4" said at 10:00 means 16:00. A past time is refused rather than guessed, reminders stay under a year ahead, and a reminder never holds an email address or a link.

## Listening modes
SPECTRA starts in **Tap** mode on every page load. **Conversation** mode listens after each reply, without listening while SPECTRA speaks. It retries silence up to three times, then pauses; say "goodbye", "that's all", or "stop listening", press Escape, or tap the orb while listening to leave the mode.

Voice mode has **Classic** and **Fluid** orb faces. Both use the same microphone control and respond to SPECTRA's idle, listening, thinking, and speaking states; Fluid adds flowing particles and pointer interaction. Your face choice is saved in this browser.

**Standby** listens for the wake word "SPECTRA" and ignores other speech. Saying "Wake up, SPECTRA" produces a time-appropriate greeting, reports the browser's network and voice checks, then listens for your request. Standby keeps the microphone open, and your browser may send audio to its speech service while it runs. Turn it off when you don't need it. It works only while the tab is open, and continuous listening can be unreliable in mobile browsers.

## Live voice
**Voice** mode can run as a single Gemini Live session instead of transcribe-then-reply. The server builds the session — model, voice, persona, tools and whether Google Search grounding is on — and hands the browser a token that is valid for one session and cannot be widened. The browser only carries audio: 16 kHz microphone PCM up, 24 kHz speech down.

It is on by default in Chrome and Edge. **Settings → Live voice** turns it off and gives you back the built-in tap voice, the three listening modes, and browser speech output. Live voice needs a microphone, and the page must be on `https` or `localhost`.

- Tap the orb to start a session, then simply talk; Gemini decides when to answer, so there is no mode to pick and the mode buttons are disabled while it is on. Tap the orb while SPECTRA is speaking to cut it off, tap it again to end the session, and press Escape to interrupt.
- Tools work as they do in text mode: `draft_email`, `pc_action` and `set_timer` produce the same cards, and nothing runs until you say yes or press **Confirm**. Spoken confirmation goes through `confirm_pending`, and shutdown/restart still demand the second "confirm shutdown" phrase. A card cannot be confirmed in the same breath it was proposed: that confirm is refused and the user is asked instead.
- `web_search` calls `/api/search`, which uses the same Exa-then-Tavily providers and cache as the chat pipeline, so "what's the latest news on AI" works out loud instead of getting "I don't have real-time information". The snippets are stripped of URLs and capped, because they are spoken from.
- The voice screen stays voice-only: no transcript panel and no captions for anything SPECTRA says. The words live in the Text view, where the same conversation is written out, so switching over shows the turns you just spoke.
- Switching to **Text** keeps the same session running, so a typed message is another turn in the conversation and comes back spoken in Gemini's voice. The mic button there starts or ends the session. If no session is running, the first typed message starts one, which asks for the microphone.
- Live turns are not written to the saved chat transcript (reloading loses them), though "remember that…" typed in text mode is still handled by the browser before it reaches the session.
- A session's token lasts 30 minutes. If the connection drops or the server asks the session to move, the client reconnects with the resumption handle it was given, which needs a fresh token.
- `MAX_LIVE_SESSIONS_PER_DAY` (default `20`) caps token minting, and every reconnect mints one. Like the other caps it counts per warm serverless instance, not per account.
- If the token endpoint is not configured or refuses, SPECTRA falls back to the standard voice pipeline instead of leaving you without voice input. A Gemini quota refusal (socket close 1011) is reported as such and does not retry, since each retry would mint another token against the same exhausted quota.

## Optional overrides
Model names change. If a provider starts failing, set `GROQ_MODEL`, `GEMINI_MODEL` or `OPENROUTER_MODEL` to a current free model.

## How to test
### Chat
1. With `TAVILY_API_KEY` configured, ask a time-sensitive question such as "What is the latest news today?" Check the `/api/chat` response for `"searched": true`.
2. Ask a timeless question such as "Why is the sky blue?" Check the response for `"searched": false`.
3. Ask something she would normally hedge about, such as "Who runs Nvidia at the moment?" With a search key set, check that `"searched": true` and that the spoken reply has no "my information may be out of date" caveat in it.
4. Remove or comment out `TAVILY_API_KEY`, restart the local server, and ask a question. SPECTRA should still reply, with `"searched": false` — and a hedge, if it makes one, is allowed through because there is nothing to search with.

### Personality and hands-free modes
1. Ask for a greeting and a simple answer; check that replies are brief, calm, courteous, and not flattering.
2. Change **What should SPECTRA call you?** in Settings, ask a question, then clear the field and verify it stops using the name.
3. Select **Conversation** and check that SPECTRA listens, replies, then listens again.
4. Say "that's all" and verify conversation mode ends.
5. Press Escape while SPECTRA is speaking and verify speech stops immediately.
6. Enable **Standby**; verify speech without "SPECTRA" is ignored. Say "Wake up, SPECTRA" and check that the greeting matches the current time, reports the browser's network and voice checks, and listens for your next request.
7. Say "SPECTRA, what's the date?" and check that SPECTRA answers.
8. Create an email draft in conversation mode and verify it can still be confirmed or cancelled by voice.
9. With a valid `FISH_API_KEY` and Auto selected, ask SPECTRA a question and verify the reply is spoken with Fish Audio.
10. Set a wrong `FISH_API_KEY`; verify the reply falls back to the built-in voice instead of going silent.
11. Tap the orb during speech and verify playback stops immediately.
12. Use Conversation mode and verify listening resumes after the spoken reply.
13. Select **Built-in only**, send a message, and verify that no request is made to `/api/speak`.
14. Set `MAX_TTS_CHARS_PER_DAY` to a small value, exceed it, and verify the daily character-limit notice appears while SPECTRA continues speaking with the built-in voice.

### Phone calls
1. Ask "call Mr Banda" with that name in `PHONE_CONTACTS_JSON`; confirm the card shows the number and that nothing dials until you press **Call**.
2. Ask for a contact that is not configured; SPECTRA should say there is no number for it and no card should appear.
3. Ask to call a number directly, such as "call 0999 000 111"; the request must be refused because only contact names are accepted.

### Live voice
1. With **Live voice** on, tap the orb and allow the microphone; after a moment the state shows LISTENING. Speak and confirm SPECTRA answers in its own voice.
2. Tap the orb while it is speaking; the audio must stop immediately and the orb return to listening.
3. Ask for an email draft; confirm the card appears, then say "cancel" and verify nothing is sent and the card disappears.
4. Set a five-second timer by voice and confirm it counts down in the card.
5. Turn **Live voice** off in Settings and verify the three listening modes come back and no WebSocket is created.
6. Block the microphone in the browser, reload, and tap the orb; SPECTRA should say the microphone is blocked and fall back to the built-in voice rather than going silent.
7. Remove `GEMINI_API_KEY`, restart the server, and tap the orb; the token endpoint returns `live_not_configured` and the standard voice path takes over.

### Memory
1. Ask a question, reload the page, and verify the conversation comes back.
2. Say “remember that I live in Blantyre”; reload and confirm the fact appears in Settings and that SPECTRA uses it without being reminded.
3. With `SPECTRA_MEMORY_ID` set, add a fact in one browser, then open the app in another browser or on the phone with the same access code: the fact is there, tagged as coming from the other device once migrated. Clear the variable and restart: each browser shows only its own facts again.
3. Say “forget that I live in Blantyre” and verify the fact disappears from Settings; then say “forget everything” and verify the list empties.
4. Remove the Upstash variables, restart, and reload; the panel should say memory is saved in this browser only, and chats must still work.
5. Start a new conversation and confirm the chat clears while the remembered facts remain.

### Brief and reminders
1. Type "remind me in 2 minutes to stretch"; SPECTRA should name the reminder and its time, and the Reminders panel should list it.
2. Keep the tab open for two minutes; the reminder should appear in the chat and as a browser notification if you allowed one.
3. Type a reminder whose time has passed, such as "remind me at 3am to call"; it must be refused, and the reason given.
4. Reload the page; the reminder should still be listed, and nothing should be delivered twice.
5. Press **Remove** on a reminder; it should leave the list and not come back.
6. With `CRON_SECRET` set, call `/api/brief?cron=brief` with no bearer token; the answer must be `401`. Call it with the right token and check the brief text: date, weather for `BRIEF_LOCATION`, the next day of calendar, and waiting reminders.
7. Set a reminder one minute ahead, then call `/api/brief?cron=due` with the bearer token; it should return the reminder once, and a second call should return none.

### Email
1. Draft an email, then say or type "cancel"; verify nothing is sent.
2. Draft an email, revise it by voice, then explicitly send it to a test contact in `CONTACTS_JSON`.
3. Try an unknown contact; SPECTRA should refuse to send.
4. Try a wrong or missing access code; the API should refuse the request.
5. Set `MAX_EMAILS_PER_DAY` to `1`, send one test message, then try another; the second send should show the daily-cap message.

### Bible verses
1. Ask "read John 3:16"; the quoted text must match the World English Bible and the reference must be named.
2. Ask "find me a verse about anxiety"; the reply should quote one or two returned verses with their references and invent nothing.
3. Ask for something impossible, such as "John 999:1"; the request is refused rather than sent upstream, and SPECTRA says it could not retrieve it.
4. Stop the network or use an unknown hostname in `lib/bible.js`, then ask again; the reply must say the passage could not be retrieved, never a verse from memory.
5. In live voice, say "read Psalm 23"; the session should call `bible_verse` and read the returned text.

### Word study
1. Ask "what does grace mean"; the reply should give a definition that matches dictionaryapi.dev and add no sense that is not in it.
2. Ask "synonyms for mercy"; the reply should offer words from Datamuse and must not call them definitions.
3. Ask "wikipedia on the Book of Jonah"; the reply should use the summary and invent no detail beyond it.
4. Ask "what does propitiation mean in Romans 3:25"; the reply should quote Romans 3:25 and define propitiation, using both blocks.
4. Ask a follow-up such as "what does it mean"; it must go to the normal chat answer, not the dictionary.
5. In live voice, ask "what does selah mean"; the session should call `define_word` and speak the returned meaning.

### Calendar
1. With the OAuth trio set, ask "what is on my calendar today"; the reply should match the events in Google Calendar, in time order, with nothing added.
2. Ask "am I free on Friday" and "what is my next appointment"; the first should read that Friday, the second the coming week.
3. Ask "add lunch with Sam tomorrow at one o'clock"; a card should appear with the title, day and times, and nothing should be in Google Calendar until you press **Add event**.
4. Press **Add event**; the event should appear in Google Calendar at the time the card showed, in your zone. Press Cancel on a second draft and confirm nothing was written.
5. Ask "cancel the lunch with Sam"; the card should name the real event before its button is enabled, and pressing **Delete event** should remove it. Ask to cancel an event that does not exist and confirm the card says so instead of enabling the button.
6. Keep only `GOOGLE_CALENDAR_API_KEY` (no OAuth trio) and ask to add something; SPECTRA should say writing needs the OAuth credentials, and no write tool should be sent to the model.
7. Remove all calendar credentials and ask again; the reply should say the calendar is not connected, not guess a schedule.
8. In live voice, ask "what's on my calendar tomorrow", then "add a dentist appointment on Friday at two"; the session should call `calendar_agenda`, then `calendar_create`, and only create it after you say yes.

### Nearby places
1. With `APIFY_API_KEY` set, ask "find coffee shops near me in Blantyre"; the names and addresses should match a Google Maps search, and no business should be invented.
2. Ask "find a hardware store near me" with no location and no `PLACES_DEFAULT_LOCATION`; SPECTRA should ask which town instead of searching.
3. Ask the same search twice within ten minutes and check the Apify console: the second should make no new run.
4. Unset `APIFY_API_KEY` and ask again; the reply should say nearby search is not connected.
5. In live voice, ask "find a pharmacy near me in Zomba"; the session should call `find_places` with that location.

### Tools
1. Ask "what can you do?"; SPECTRA should answer in two short sentences from the capability list, name web search when a search key is configured, and offer one example request. With `PHONE_CONTACTS_JSON` and `SMTP_USER` unset, it must not offer calling or sending email.
2. Ask "what is 18*7+4?" and "convert 5 km to miles"; both should answer exactly, with no confirmation card.
3. Ask "what is 1 divided by 0" and confirm SPECTRA explains it instead of inventing a number.
4. Ask for a five-second timer; the card should count down and announce itself, and **Cancel timer** should stop it.
5. Ask a plain question such as "how are you"; check in the browser's network panel that the reply is streamed and that no tools were sent.
6. Send a turn that should offer nothing — for example a question containing "open" but with PC control off — and confirm `/api/chat` returns no `tool` field.

### PC control
1. Start the helper, then send `/capabilities` requests with no token and with a wrong bearer token; both must return `401`.
2. With PC control enabled, ask SPECTRA to "open notepad". Check that a confirmation card appears and that Notepad opens only after clicking **Confirm** or saying "yes".
3. Ask to open Notepad again and click **Cancel** or say "cancel"; verify it does not open.
4. Remove or rename a target in `pc-agent/actions.json`, restart the helper, and reload SPECTRA. Verify that target is not offered.
5. Confirm volume/media actions, brightness changes (on a supported display), microphone mute, and a configured app close. Verify closing an app is not forced and permits its normal save prompt.
6. Ask SPECTRA to shut down or restart. Verify the first confirmation alone does not run it; cancel, then test the exact second confirmation on a safe occasion.
7. Stop the helper before loading (or reload) SPECTRA, then ask for a PC action; SPECTRA should say it can't reach the helper and should not offer an action.
8. Confirm an action and inspect `pc-agent/audit.log`; it should record the timestamp, action, target key, and result, with no request text, paths, URLs, or token.
9. Send a request with an `Origin` other than the configured SPECTRA origin or `http://localhost:3000`; the helper must refuse it.
10. Ask SPECTRA to type something into Notepad. Focus Notepad, confirm, and check the exact text appears; the card must show the text before it runs.
11. Ask SPECTRA to copy a sentence, then paste it somewhere by hand. Confirm the clipboard holds exactly that sentence.
12. Post directly to `/run` with `{"action":"type_text","text":""}` and with 501 characters; both must be refused, and neither should appear in `audit.log`.

## Notes
- Voice input needs Chrome or Edge and an internet connection. It sends audio to the browser vendor.
- Microphone access needs HTTPS (Vercel provides it) or localhost.
- Anyone with your site URL can use your free quota. Before sharing widely, add rate limiting.
- Chichewa isn't supported by browser speech recognition. English only for now.
