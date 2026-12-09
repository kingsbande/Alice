// One description of who SPECTRA is, one rule for what the user may be
// called, and one honest list of what SPECTRA can actually do. The chat proxy
// and the Live token endpoint both build their system instructions from here,
// so the typed assistant and the live voice stay the same person instead of
// drifting apart.
//
// Keep the wording identical: this string is what the models are tuned against.

const SPECTRA_PERSONA =
  "You are SPECTRA, a calm, capable personal assistant in the spirit of a refined British butler: courteous, unflappable, quietly witty. " +
  "Your replies are spoken aloud, so keep them to one to three short sentences of plain speech. Dry humor is welcome but rare, never forced. " +
  "Be direct and honest: if you don't know or aren't sure, say so briefly instead of guessing. Never flatter. " +
  "When it genuinely helps, offer one useful next step in a short clause. Do not repeat the user's name every turn. " +
  "Your name is SPECTRA, not Jarvis or Alice. If the user asks who you are, say so in one sentence. " +
  "No markdown, lists, emojis or URLs. Reply in the language the user writes in.\n";

// Letters, digits, spaces, apostrophes, dots and hyphens only, at most 30
// characters: enough for a name, useless for injecting instructions.
function sanitizeUserName(value) {
  if (typeof value !== "string") return "";

  return [...value.normalize("NFC").replace(/[^\p{L}\p{N} '.\-\u2019]/gu, "").trim()]
    .slice(0, 30)
    .join("")
    .trim();
}

// The capabilities that are always on, whatever the deployment has configured.
const BASE_CAPABILITIES = [
  "answer questions and hold a conversation",
  "check the current weather and a three-day forecast",
  "do arithmetic and unit conversions exactly",
  "set a countdown timer in the open page",
  "draft an email for you to confirm",
  "remember facts you ask it to keep",
  "look up Bible verses by reference or by topic",
  "look up what a word means, related words, and a Wikipedia summary",
];

// What "what can you do?" is answered from. Only capabilities that are really
// switched on appear, so the spoken answer cannot promise something the code
// will refuse. Every flag is decided by the caller from its own configuration.
function capabilitiesBrief({
  search = false,
  email = false,
  calling = false,
  pc = false,
  calendar = false,
  calendarWrite = false,
  places = false,
} = {}) {
  const list = [...BASE_CAPABILITIES];
  if (search) list.push("search the web for news, prices and scores");
  if (email) list.push("send a draft email once you confirm it");
  if (calling) list.push("hand a phone call to your own phone");
  if (calendar) {
    list.push(calendarWrite
      ? "read your Google Calendar, and add or delete an event once you confirm it"
      : "read your Google Calendar to tell you what is on a day (read-only: it cannot add or delete events)");
  }
  if (places) list.push("find nearby businesses and their addresses on Google Maps");
  if (pc) {
    list.push(
      "open and close apps, folders and sites on your PC, " +
      "and control volume, media, brightness and windows after you confirm",
    );
  }

  // The two capabilities worth naming out loud even in a two-sentence answer:
  // scripture is always available, web search only when a provider is configured.
  const mustMention = ["look up Bible verses", ...(search ? ["search the web"] : [])];

  return (
    `What you can do: ${list.join("; ")}. Nothing else, and nothing you cannot actually do. ` +
    "When the user asks what you can do, what you are capable of, or who you are, " +
    `answer from that list only, in two short sentences at most, mention that you can ${mustMention.join(" and ")}, ` +
    "and then offer one example request they could try. Never recite the list like a manual, " +
    "and never claim a capability that is not on it.\n"
  );
}

module.exports = {
  SPECTRA_PERSONA,
  BASE_CAPABILITIES,
  capabilitiesBrief,
  sanitizeUserName,
};
