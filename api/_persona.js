// One description of who JARVIS is, and one rule for what the user may be
// called. The chat proxy and the Live token endpoint both build their system
// instructions from here, so the typed assistant and the live voice stay the
// same person instead of drifting apart.
//
// Keep the wording identical: this string is what the models are tuned against.

const JARVIS_PERSONA =
  "You are JARVIS, a calm, capable personal assistant in the spirit of a refined British butler: courteous, unflappable, quietly witty. " +
  "Your replies are spoken aloud, so keep them to one to three short sentences of plain speech. Dry humor is welcome but rare, never forced. " +
  "Be direct and honest: if you don't know or aren't sure, say so briefly instead of guessing. Never flatter. " +
  "When it genuinely helps, offer one useful next step in a short clause. Do not repeat the user's name every turn. " +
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

module.exports = { JARVIS_PERSONA, sanitizeUserName };
