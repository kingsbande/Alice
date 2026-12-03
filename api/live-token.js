// Issues a short-lived ephemeral token for the Gemini Live API and locks the
// session down on the server. The real GEMINI_API_KEY only ever lives here; the
// browser gets the token's `name`, which works only for a live session and only
// until it expires.
//
// Body shape taken from the live v1beta discovery document (auth_tokens.create ->
// AuthToken -> bidiGenerateContentSetup), not from the prose docs, which still
// show an older `liveConnectConstraints` field this endpoint rejects.
//
// Everything that must not be left to the browser is decided in this file: the
// model, the voice, the system instruction, which tools exist, and whether
// Google Search grounding is on. The token cannot be widened later.
const { checkAccess } = require("./_auth.js");
const { JARVIS_PERSONA, sanitizeUserName } = require("./_persona.js");
const { PC_ACTIONS, TOOLS_BY_NAME } = require("./_tools.js");

// v1beta is required: ephemeral tokens do not exist in v1.
const AUTH_TOKENS_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
const DEFAULT_MODEL = "gemini-3.8-live";
const DEFAULT_VOICE = "Algieba";
const TOKEN_LIFETIME_MS = 30 * 60 * 1000;
const NEW_SESSION_WINDOW_MS = 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8000;
const DEFAULT_MAX_SESSIONS_PER_DAY = 20;

// Prebuilt voices available to the Live models. An unrecognised value falls back
// to the default rather than failing the session after the user has spoken.
const LIVE_VOICES = new Set([
  "Kore", "Puck", "Charon", "Zephyr", "Fenrir", "Aoede", "Leda", "Orus",
  "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba",
  "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
  "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi",
  "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
]);

// Best-effort daily cap. Serverless instances do not share memory, so this
// throttles one warm instance; use a durable counter for a hard limit.
let sessionCount = 0;
let sessionDate = "";

function getDailyLimit() {
  const configured = Number(process.env.MAX_LIVE_SESSIONS_PER_DAY);
  return Number.isSafeInteger(configured) && configured >= 0
    ? configured
    : DEFAULT_MAX_SESSIONS_PER_DAY;
}

function reserveSession() {
  const today = new Date().toISOString().slice(0, 10);
  if (sessionDate !== today) {
    sessionDate = today;
    sessionCount = 0;
  }
  const limit = getDailyLimit();
  if (sessionCount + 1 > limit) return false;
  sessionCount += 1;
  return true;
}

function releaseSession() {
  const today = new Date().toISOString().slice(0, 10);
  if (sessionDate === today) sessionCount = Math.max(0, sessionCount - 1);
}

function getModelId() {
  const configured = typeof process.env.GEMINI_LIVE_MODEL === "string"
    ? process.env.GEMINI_LIVE_MODEL.trim().replace(/^models\//, "")
    : "";
  return configured || DEFAULT_MODEL;
}

function getVoice() {
  const configured = typeof process.env.GEMINI_LIVE_VOICE === "string"
    ? process.env.GEMINI_LIVE_VOICE.trim()
    : "";
  return LIVE_VOICES.has(configured) ? configured : DEFAULT_VOICE;
}

function rfc3339(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function buildInstruction(userName) {
  const today = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Blantyre",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());

  return (
    JARVIS_PERSONA +
    `Today's date is ${today}.\n` +
    (userName ? `\nThe user prefers to be addressed as "${userName}". Use it occasionally, not in every reply.` : "") +
    "\nYou are speaking out loud: use short, natural sentences and never read out markdown, lists, symbols or emoji. " +
    "Always speak in English, using a natural US English accent and vocabulary. " +
    "The microphone is English-language input. If a transcript looks like mistranslated or incorrectly transcribed English, interpret it as English and answer in English. " +
    "Do not switch languages because of a previous turn or because the topic contains foreign words. " +
    "Use English even when the user's words come from another language, unless they explicitly ask you to speak a specific language. " +
    "For anything that changes — news, prices, scores, who currently holds a role, today's events — call web_search before answering, " +
    "and never say you lack real-time information without trying it. " +
    "You can never send email or control the PC yourself; call the tools and the user will confirm. " +
    "Never say an email was sent or an action was done until a tool tells you it happened. " +
    "When a draft or PC action is on screen, ask for a plain yes or no, then call confirm_pending: " +
    "decision confirm runs it, decision cancel discards it. For shutdown or restart, ask them to say " +
    "\"confirm shutdown\" or \"confirm restart\" first.\n"
  );
}

// pc_action is declared for Live with a plain target string instead of the
// chat path's per-request enum, because the helper's capabilities are not sent
// to this endpoint. The browser still validates every proposal against the live
// capabilities exactly as the confirmed chat flow does.
function pcActionDeclaration() {
  return {
    name: "pc_action",
    description:
      "Propose one PC action. The user must confirm it before it can run. Supply a target for open_app, close_app, open_folder and open_site; supply an http or https URL for open_url; supply text for type_text and clipboard_copy.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: PC_ACTIONS, description: "The control to perform." },
        target: {
          type: "string",
          description: "A configured app, folder or site name. Omit it for plain controls.",
        },
        text: { type: "string", description: "Text to type or copy, at most 500 characters." },
        url: { type: "string", description: "An http or https address to open." },
      },
      required: ["action"],
    },
  };
}

// The Live API's Schema message knows fewer keywords than the chat path's
// OpenAI-style schema, and rejects the whole request for one unknown key
// (`additionalProperties` is the offender). Keep only what it documents.
const LIVE_SCHEMA_KEYS = new Set([
  "required", "minItems", "maxProperties", "propertyOrdering", "minLength",
  "nullable", "properties", "pattern", "title", "description", "type",
  "minimum", "default", "maxLength", "minProperties", "anyOf", "example",
  "enum", "maximum", "maxItems", "format", "items",
]);

function toLiveSchema(value) {
  if (Array.isArray(value)) return value.map(toLiveSchema);
  if (!value || typeof value !== "object") return value;

  const clean = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!LIVE_SCHEMA_KEYS.has(key)) continue;
    clean[key] = key === "properties" && entry && typeof entry === "object"
      ? Object.fromEntries(Object.entries(entry).map(([name, schema]) => [name, toLiveSchema(schema)]))
      : toLiveSchema(entry);
  }
  return clean;
}

// The model cannot send an email or touch the PC; confirm_pending is how the
// browser learns that the user agreed to the card it is already showing.
function confirmPendingDeclaration() {
  return {
    name: "confirm_pending",
    description:
      "Act on the confirmation card that is on screen. Call it only after the user has answered: decision confirm runs the pending draft or PC action, decision cancel throws it away. It does nothing when no card is waiting.",
    parameters: {
      type: "object",
      properties: {
        decision: {
          type: "string",
          enum: ["confirm", "cancel"],
          description: "confirm to run the pending action, cancel to discard it.",
        },
      },
      required: ["decision"],
    },
  };
}

// Live voice has no chat pipeline behind it, so search travels as a tool call back
// to /api/search rather than depending on the model's own grounding.
function webSearchDeclaration() {
  return {
    name: "web_search",
    description:
      "Search the web for current facts: news, prices, scores, weather elsewhere, who holds a role now, anything that may have changed recently. Always try it before saying you cannot access real-time information.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "A short search query, for example latest AI news." },
      },
      required: ["query"],
    },
  };
}

// Calling is a hand-off: the server resolves the number only after the user agrees,
// so the model never sees one.
function callContactDeclaration() {
  return {
    name: "call_contact",
    description:
      "Hand a phone call to the user's phone by contact name. The user confirms first, and you never speak on the call. Never pass a phone number.",
    parameters: {
      type: "object",
      properties: {
        contact: { type: "string", description: "The contact's name, never a phone number." },
      },
      required: ["contact"],
    },
  };
}

function buildTools({ pcEnabled, search }) {
  const declarations = [webSearchDeclaration(), callContactDeclaration()];
  const draft = TOOLS_BY_NAME.get("draft_email");
  declarations.push({ name: draft.name, description: draft.description, parameters: toLiveSchema(draft.parameters) });

  // A timer needs nothing from the server, so it can run as soon as it is asked for.
  const timer = TOOLS_BY_NAME.get("set_timer");
  if (timer) {
    declarations.push({ name: timer.name, description: timer.description, parameters: toLiveSchema(timer.parameters) });
  }

  if (pcEnabled) declarations.push(pcActionDeclaration());
  declarations.push(confirmPendingDeclaration());

  const tools = [{ functionDeclarations: declarations }];
  // googleSearch may sit alongside function declarations on the Gemini API
  // (Gemini 3 tool combinations are in preview). If a session fails to set up
  // with this on, turn GEMINI_LIVE_SEARCH off rather than editing the code.
  if (search) tools.push({ googleSearch: {} });
  return tools;
}

// The fields this endpoint owns. Everything here overwrites whatever the client
// sends in its own setup message, so the model, voice, instruction and tools
// cannot be widened in the browser. sessionResumption is deliberately left out
// of this list: reconnecting needs the client to pass the handle it was given,
// and that is the one field it may control.
const LOCKED_FIELDS = [
  "model",
  "generationConfig",
  "systemInstruction",
  "tools",
  "inputAudioTranscription",
  "outputAudioTranscription",
  "contextWindowCompression",
];

function buildSetup({ model, voice, userName, pcEnabled, search }) {
  return {
    model: `models/${model}`,
    // responseModalities and speechConfig belong to generationConfig here.
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        languageCode: "en-US",
        voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
      },
    },
    systemInstruction: { parts: [{ text: buildInstruction(userName) }] },
    tools: buildTools({ pcEnabled, search }),
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    // sessionResumption is deliberately not set here: it is outside the mask so
    // the client can pass a resumption handle when it reconnects.
    // Long conversations keep working instead of hitting the window limit.
    contextWindowCompression: { triggerTokens: "25600", slidingWindow: { targetTokens: "12800" } },
    // thinkingConfig and enableAffectiveDialog are deliberately absent:
    // neither is supported on gemini-3.8-live.
  };
}

async function liveTokenHandler(req, res) {
  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  if (!process.env.GEMINI_API_KEY) {
    return res.status(500).json({ error: "live_not_configured" });
  }

  if (!reserveSession()) {
    return res.status(429).json({ error: "live_limit" });
  }

  const model = getModelId();
  const voice = getVoice();
  const userName = sanitizeUserName(req.body?.userName);
  const pcEnabled = req.body?.pcEnabled === true;
  const search = process.env.GEMINI_LIVE_SEARCH === "true";

  const now = Date.now();
  const expiresAt = rfc3339(new Date(now + TOKEN_LIFETIME_MS));
  const body = {
    uses: 1,
    expireTime: expiresAt,
    newSessionExpireTime: rfc3339(new Date(now + NEW_SESSION_WINDOW_MS)),
    fieldMask: LOCKED_FIELDS.join(","),
    bidiGenerateContentSetup: buildSetup({ model, voice, userName, pcEnabled, search }),
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let upstreamStatus = null;

  try {
    const response = await fetch(AUTH_TOKENS_URL, {
      method: "POST",
      headers: {
        "x-goog-api-key": process.env.GEMINI_API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    upstreamStatus = response.status;

    if (!response.ok) {
      releaseSession();
      // Status only: never the token, the instruction or anything the user said.
      console.warn("[alice live-token]", { upstreamStatus });
      return res.status(response.status === 429 ? 429 : 502).json({
        error: response.status === 429 ? "live_rate_limited" : "live_unavailable",
      });
    }

    const token = await response.json();
    if (!token || typeof token.name !== "string" || !token.name) {
      releaseSession();
      console.warn("[alice live-token]", { upstreamStatus, errorCode: "no_token" });
      return res.status(502).json({ error: "live_unavailable" });
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ token: token.name, model, expiresAt });
  } catch (error) {
    releaseSession();
    const timedOut = error && error.name === "AbortError";
    console.warn("[alice live-token]", { upstreamStatus, errorCode: timedOut ? "timeout" : "unreachable" });
    return res.status(timedOut ? 504 : 502).json({
      error: timedOut ? "live_timeout" : "live_unavailable",
    });
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = liveTokenHandler;
module.exports.buildInstruction = buildInstruction;
module.exports.buildSetup = buildSetup;
module.exports.getVoice = getVoice;
