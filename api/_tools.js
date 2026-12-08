// The one place that declares what SPECTRA can do.
//
// Every tool is described here: when it is offered to the model, the JSON schema
// the model sees, how a proposal is validated, and what SPECTRA says about it. Adding
// a tool means adding an entry below plus (for client tools) one card/runner in
// app.js — not three separate edits across the chat handler.
//
// Two modes:
//   "server" — done inside /api/chat, answered from the same response, no model
//              round trip and no confirmation card (arithmetic, unit conversion).
//   "client" — the model only *proposes*; the browser validates, shows a card where
//              `confirm` is true, and runs it (email, PC control, timers).
//
// Nothing here trusts the model: every proposal goes through that tool's validate().

const {
  canWriteCalendar,
  describeCreate,
  describeDelete,
  validateCreateEvent,
  validateDeleteEvent,
} = require("./_calendar.js");

const OFFLINE_MESSAGE = "SPECTRA's reply needs a server connection just now.";

function sanitizeKeyList(list) {
  const validKey = /^[a-z0-9 _-]{1,30}$/i;
  return Array.isArray(list)
    ? [...new Set(list.filter((key) => typeof key === "string" && validKey.test(key)))].slice(0, 30)
    : [];
}

/* ---------- PC control ---------- */

// Kept in step with pc-agent/server.js: an action here that the helper does not
// support is harmless (the helper rejects it) but a missing one cannot be used.
const PC_ACTIONS = [
  "open_app",
  "open_folder",
  "open_site",
  "open_url",
  "close_app",
  "volume_up",
  "volume_down",
  "mute",
  "media_play_pause",
  "media_next",
  "media_previous",
  "brightness_up",
  "brightness_down",
  "microphone_mute",
  "lock_screen",
  "switch_window",
  "close_window",
  "minimize_all",
  "type_text",
  "clipboard_copy",
  "clipboard_paste",
  "shutdown",
  "restart",
];

const PC_ACTION_TARGETS = {
  open_app: "apps",
  open_folder: "folders",
  open_site: "sites",
  close_app: "apps",
};

// Actions that carry a `text` argument instead of a target.
const PC_TEXT_ACTIONS = ["type_text", "clipboard_copy"];
const PC_URL_ACTIONS = ["open_url"];
const PC_TEXT_LIMIT = 500;
const PC_URL_LIMIT = 2048;

const PC_ACTION_QUESTIONS = {
  open_app: (target) => `Shall I open ${target}?`,
  open_folder: (target) => `Shall I open the ${target} folder?`,
  open_site: (target) => `Shall I open ${target}?`,
  open_url: (url) => `Shall I open ${url}?`,
  close_app: (target) => `Shall I close ${target}?`,
  volume_up: () => "Shall I turn the volume up?",
  volume_down: () => "Shall I turn the volume down?",
  mute: () => "Shall I mute the audio?",
  media_play_pause: () => "Shall I toggle media playback?",
  media_next: () => "Shall I skip to the next track?",
  media_previous: () => "Shall I return to the previous track?",
  brightness_up: () => "Shall I raise the screen brightness?",
  brightness_down: () => "Shall I lower the screen brightness?",
  microphone_mute: () => "Shall I toggle the default microphone mute?",
  lock_screen: () => "Shall I lock the screen?",
  switch_window: () => "Shall I switch to the next window?",
  close_window: () => "Shall I close the window in front? Unsaved work may be lost.",
  minimize_all: () => "Shall I show the desktop?",
  type_text: (target, text) => `Shall I type "${preview(text)}" into the window in front?`,
  clipboard_copy: (target, text) => `Shall I copy "${preview(text)}" to the clipboard?`,
  clipboard_paste: () => "Shall I paste what is on the clipboard?",
  shutdown: () => "Shall I shut down the System?",
  restart: () => "Shall I restart the system?",
};

function preview(text) {
  const single = String(text || "").replace(/\s+/g, " ").trim();
  return single.length > 60 ? `${single.slice(0, 57)}…` : single;
}

function sanitizePcCapabilities(value) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    apps: sanitizeKeyList(input.apps),
    folders: sanitizeKeyList(input.folders),
    sites: sanitizeKeyList(input.sites),
    controls: sanitizeKeyList(input.controls),
  };
}

function buildPcActionSchema(capabilities) {
  const targetNames = [...new Set([
    ...capabilities.apps,
    ...capabilities.folders,
    ...capabilities.sites,
  ])];
  const plainActions = PC_ACTIONS.filter(
    (action) => !PC_ACTION_TARGETS[action] &&
      !PC_TEXT_ACTIONS.includes(action) &&
      !PC_URL_ACTIONS.includes(action),
  );
  return {
    type: "object",
    properties: {
      action: { type: "string", enum: PC_ACTIONS },
      target: { type: "string", enum: targetNames },
      text: { type: "string", description: `Text to type or copy, at most ${PC_TEXT_LIMIT} characters.` },
      url: { type: "string", maxLength: PC_URL_LIMIT, description: `An http or https URL to open, at most ${PC_URL_LIMIT} characters.` },
    },
    required: ["action"],
    anyOf: [
      {
        properties: { action: { enum: Object.keys(PC_ACTION_TARGETS) } },
        required: ["action", "target"],
      },
      {
        properties: { action: { enum: PC_TEXT_ACTIONS } },
        required: ["action", "text"],
      },
      {
        properties: { action: { enum: PC_URL_ACTIONS } },
        required: ["action", "url"],
      },
      {
        properties: { action: { enum: plainActions } },
        required: ["action"],
      },
    ],
    additionalProperties: false,
  };
}

function validatePcActionText(value) {
  if (typeof value !== "string") return null;
  // Newlines and tabs are useful when typing; other control characters are not.
  const text = value.replace(/\r\n?/g, "\n").replace(/[^\S\n\t]+/g, " ").trim();
  if (!text || text.length > PC_TEXT_LIMIT) return null;
  return text;
}

function validatePcActionUrl(value) {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (!input || input.length > PC_URL_LIMIT || /\s/.test(input)) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    return null;
  }
  return url.href;
}

function validatePcAction(value, capabilities) {
  if (!value || typeof value !== "object" || !PC_ACTIONS.includes(value.action)) return null;
  if (PC_URL_ACTIONS.includes(value.action)) {
    if (!capabilities.controls.includes(value.action)) return null;
    const url = validatePcActionUrl(value.url);
    if (!url || (value.target != null && value.target !== "") ||
        (value.text != null && value.text !== "")) return null;
    return { action: value.action, target: null, text: null, url };
  }
  if (value.url != null && value.url !== "") return null;
  const targetGroup = PC_ACTION_TARGETS[value.action];
  if (targetGroup) {
    if (typeof value.target !== "string" || !capabilities[targetGroup].includes(value.target)) return null;
    if (value.text != null) return null;
    return { action: value.action, target: value.target, text: null };
  }
  if (!capabilities.controls.includes(value.action)) return null;
  if (PC_TEXT_ACTIONS.includes(value.action)) {
    const text = validatePcActionText(value.text);
    if (!text) return null;
    if (value.target != null && value.target !== "") return null;
    return { action: value.action, target: null, text };
  }
  if (value.target != null && value.target !== "") return null;
  if (value.text != null) return null;
  return { action: value.action, target: null, text: null };
}

/* ---------- email ---------- */

// A name only. A model that puts a number here would write a phone number into the
// transcript, and the number itself is resolved server-side after the user agrees.
function validateCallContact(value) {
  if (typeof value !== "string") return null;
  const contact = value.trim().replace(/\s+/g, " ");
  if (contact.length < 2 || contact.length > 120) return null;
  if (/[0-9@]/.test(contact)) return null;
  if (!/^\p{L}[\p{L} '.\-]*$/u.test(contact)) return null;
  return { contact };
}

function validateDraftEmail(value) {
  if (
    !value ||
    typeof value.recipient !== "string" ||
    typeof value.subject !== "string" ||
    typeof value.body !== "string"
  ) {
    return null;
  }

  const recipient = value.recipient.trim().replace(/\s+/g, " ");
  const subject = value.subject.replace(/[\r\n]+/g, " ").trim();
  const body = value.body.trim();
  if (
    !recipient ||
    recipient.length > 120 ||
    recipient.includes("@") ||
    !subject ||
    subject.length > 150 ||
    !body ||
    body.length > 3000
  ) {
    return null;
  }

  return { recipient, subject, body };
}

/* ---------- arithmetic ---------- */

const MAX_EXPRESSION_LENGTH = 200;

// A tiny recursive-descent parser. Deliberately not eval() or Function(): the
// expression comes from a language model, so it is parsed, never executed.
function calculate(expression) {
  if (typeof expression !== "string") return null;
  const source = expression
    .replace(/[×∙·]/g, "*")
    .replace(/[÷]/g, "/")
    .replace(/[−–]/g, "-")
    .replace(/,/g, "")
    .trim();
  if (!source || source.length > MAX_EXPRESSION_LENGTH) return null;
  if (!/^[0-9+\-*/%^().\s]+$/.test(source)) return null;

  let index = 0;
  const peek = () => source[index];
  const skipSpace = () => { while (/\s/.test(source[index])) index += 1; };

  function parseExpression() {
    let value = parseTerm();
    for (;;) {
      skipSpace();
      const op = peek();
      if (op !== "+" && op !== "-") return value;
      index += 1;
      const right = parseTerm();
      value = op === "+" ? value + right : value - right;
    }
  }

  function parseTerm() {
    let value = parseUnary();
    for (;;) {
      skipSpace();
      const op = peek();
      if (op !== "*" && op !== "/" && op !== "%") return value;
      index += 1;
      const right = parseUnary();
      if ((op === "/" || op === "%") && right === 0) throw new Error("divide by zero");
      if (op === "*") value *= right;
      else if (op === "/") value /= right;
      else value %= right;
    }
  }

  function parseUnary() {
    skipSpace();
    if (peek() === "-") { index += 1; return -parseUnary(); }
    if (peek() === "+") { index += 1; return parseUnary(); }
    return parsePower();
  }

  function parsePower() {
    const base = parsePrimary();
    skipSpace();
    if (peek() !== "^") return base;
    index += 1;
    const exponent = parseUnary();
    const result = base ** exponent;
    if (!Number.isFinite(result)) throw new Error("overflow");
    return result;
  }

  function parsePrimary() {
    skipSpace();
    if (peek() === "(") {
      index += 1;
      const value = parseExpression();
      skipSpace();
      if (peek() !== ")") throw new Error("unbalanced parentheses");
      index += 1;
      return value;
    }
    const start = index;
    while (/[0-9.]/.test(source[index])) index += 1;
    if (start === index) throw new Error("expected a number");
    const value = Number(source.slice(start, index));
    if (!Number.isFinite(value)) throw new Error("bad number");
    return value;
  }

  try {
    const result = parseExpression();
    skipSpace();
    if (index !== source.length) return null;
    return Number.isFinite(result) ? result : null;
  } catch {
    return null;
  }
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return "";
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

/* ---------- unit conversion ---------- */

// Factor to the base unit of each family. Temperature is handled separately
// because it is affine rather than multiplicative.
const UNITS = {
  // length (metres)
  mm: { family: "length", factor: 0.001, spoken: "millimetres" },
  cm: { family: "length", factor: 0.01, spoken: "centimetres" },
  m: { family: "length", factor: 1, spoken: "metres" },
  km: { family: "length", factor: 1000, spoken: "kilometres" },
  in: { family: "length", factor: 0.0254, spoken: "inches" },
  ft: { family: "length", factor: 0.3048, spoken: "feet" },
  yd: { family: "length", factor: 0.9144, spoken: "yards" },
  mi: { family: "length", factor: 1609.344, spoken: "miles" },
  // mass (kilograms)
  mg: { family: "mass", factor: 1e-6, spoken: "milligrams" },
  g: { family: "mass", factor: 0.001, spoken: "grams" },
  kg: { family: "mass", factor: 1, spoken: "kilograms" },
  t: { family: "mass", factor: 1000, spoken: "tonnes" },
  oz: { family: "mass", factor: 0.028349523125, spoken: "ounces" },
  lb: { family: "mass", factor: 0.45359237, spoken: "pounds" },
  // volume (litres)
  ml: { family: "volume", factor: 0.001, spoken: "millilitres" },
  l: { family: "volume", factor: 1, spoken: "litres" },
  cup: { family: "volume", factor: 0.24, spoken: "cups" },
  pint: { family: "volume", factor: 0.473176473, spoken: "pints" },
  gallon: { family: "volume", factor: 3.785411784, spoken: "gallons" },
  // speed (metres per second)
  ms: { family: "speed", factor: 1, spoken: "metres per second" },
  kmh: { family: "speed", factor: 1 / 3.6, spoken: "kilometres per hour" },
  mph: { family: "speed", factor: 0.44704, spoken: "miles per hour" },
  knot: { family: "speed", factor: 0.514444, spoken: "knots" },
  // data (bytes, decimal)
  b: { family: "data", factor: 1, spoken: "bytes" },
  kb: { family: "data", factor: 1000, spoken: "kilobytes" },
  mb: { family: "data", factor: 1e6, spoken: "megabytes" },
  gb: { family: "data", factor: 1e9, spoken: "gigabytes" },
  tb: { family: "data", factor: 1e12, spoken: "terabytes" },
  kib: { family: "data", factor: 1024, spoken: "kibibytes" },
  mib: { family: "data", factor: 1024 ** 2, spoken: "mebibytes" },
  gib: { family: "data", factor: 1024 ** 3, spoken: "gibibytes" },
  // time (seconds)
  s: { family: "time", factor: 1, spoken: "seconds" },
  min: { family: "time", factor: 60, spoken: "minutes" },
  h: { family: "time", factor: 3600, spoken: "hours" },
  day: { family: "time", factor: 86400, spoken: "days" },
  week: { family: "time", factor: 604800, spoken: "weeks" },
  // temperature
  c: { family: "temperature", factor: 1, spoken: "degrees Celsius" },
  f: { family: "temperature", factor: 1, spoken: "degrees Fahrenheit" },
  k: { family: "temperature", factor: 1, spoken: "kelvin" },
};

const UNIT_NAMES = [...new Set([
  ...Object.keys(UNITS),
  "metre", "metres", "meter", "meters", "kilometre", "kilometres", "kilometer", "kilometers",
  "centimetre", "centimetres", "centimeter", "centimeters", "millimetre", "millimetres",
  "inch", "inches", "foot", "feet", "yard", "yards", "mile", "miles",
  "gram", "grams", "kilogram", "kilograms", "milligram", "milligrams", "tonne", "tonnes",
  "pound", "pounds", "ounce", "ounces",
  "litre", "litres", "liter", "liters", "millilitre", "millilitres", "milliliter", "milliliters",
  "gallon", "gallons", "pint", "pints", "cup", "cups",
  "celsius", "fahrenheit", "kelvin",
  "second", "seconds", "minute", "minutes", "hour", "hours", "day", "days", "week", "weeks",
  "kilometres per hour", "kilometers per hour", "miles per hour", "metres per second", "knots",
  "byte", "bytes", "kilobyte", "kilobytes", "megabyte", "megabytes", "gigabyte", "gigabytes",
  "terabyte", "terabytes", "mebibyte", "mebibytes", "gibibyte", "gibibytes",
])];

const UNIT_ALIASES = {
  metre: "m", metres: "m", meter: "m", meters: "m",
  kilometre: "km", kilometres: "km", kilometer: "km", kilometers: "km",
  centimetre: "cm", centimetres: "cm", centimeter: "cm", centimeters: "cm",
  millimetre: "mm", millimetres: "mm", millimeter: "mm", millimeters: "mm",
  inch: "in", inches: "in", foot: "ft", feet: "ft", yard: "yd", yards: "yd",
  mile: "mi", miles: "mi",
  gram: "g", grams: "g", kilogram: "kg", kilograms: "kg",
  milligram: "mg", milligrams: "mg", tonne: "t", tonnes: "t",
  pound: "lb", pounds: "lb", ounce: "oz", ounces: "oz",
  litre: "l", litres: "l", liter: "l", liters: "l",
  millilitre: "ml", millilitres: "ml", milliliter: "ml", milliliters: "ml",
  gallon: "gallon", gallons: "gallon", pint: "pint", pints: "pint", cup: "cup", cups: "cup",
  celsius: "c", fahrenheit: "f", kelvin: "k",
  second: "s", seconds: "s", minute: "min", minutes: "min", hour: "h", hours: "h",
  day: "day", days: "day", week: "week", weeks: "week",
  "kilometres per hour": "kmh", "kilometers per hour": "kmh", "miles per hour": "mph",
  "metres per second": "ms", knot: "knot", knots: "knot",
  byte: "b", bytes: "b", kilobyte: "kb", kilobytes: "kb", megabyte: "mb", megabytes: "mb",
  gigabyte: "gb", gigabytes: "gb", terabyte: "tb", terabytes: "tb",
  mebibyte: "mib", mebibytes: "mib", gibibyte: "gib", gibibytes: "gib",
};

function normalizeUnit(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/\s+/g, " ");
  const unit = UNITS[key] ? key : UNIT_ALIASES[key];
  return unit && UNITS[unit] ? unit : null;
}

function convertUnits(value, from, to) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const fromUnit = normalizeUnit(from);
  const toUnit = normalizeUnit(to);
  if (!fromUnit || !toUnit) return null;
  const a = UNITS[fromUnit];
  const b = UNITS[toUnit];
  if (a.family !== b.family) return null;

  let base;
  if (a.family === "temperature") {
    base = fromUnit === "c" ? value : fromUnit === "f" ? (value - 32) * (5 / 9) : value - 273.15;
    const result = toUnit === "c" ? base : toUnit === "f" ? base * (9 / 5) + 32 : base + 273.15;
    return Number.isFinite(result) ? { value: result, fromUnit, toUnit, family: a.family } : null;
  }

  base = value * a.factor;
  const result = base / b.factor;
  return Number.isFinite(result) ? { value: result, fromUnit, toUnit, family: a.family } : null;
}

/* ---------- timers ---------- */

const TIMER_MIN_SECONDS = 5;
const TIMER_MAX_SECONDS = 3 * 60 * 60;

function formatDuration(seconds) {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  const parts = [];
  if (hours) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  if (rest || !parts.length) parts.push(`${rest} second${rest === 1 ? "" : "s"}`);
  return parts.join(" ");
}

function validateTimer(value) {
  if (!value || typeof value !== "object") return null;
  const seconds = Number(value.seconds);
  if (!Number.isFinite(seconds)) return null;
  const rounded = Math.round(seconds);
  if (rounded < TIMER_MIN_SECONDS || rounded > TIMER_MAX_SECONDS) return null;
  const label = typeof value.label === "string"
    ? value.label.replace(/\s+/g, " ").trim().slice(0, 80)
    : "";
  return { seconds: rounded, label };
}

/* ---------- the registry ---------- */

const TOOLS = [
  {
    name: "draft_email",
    mode: "client",
    confirm: true,
    prompt: "To draft an email, call draft_email with a contact name, never an email address. You can never send email yourself; the user must confirm first.",
    when: ({ message }) => /\b(?:e-?mail|mail|write to|send)\b/i.test(message),
    description: "Draft an email to a contact by name. Never send it.",
    parameters: {
      type: "object",
      properties: {
        recipient: { type: "string", description: "The contact's name, not an email address." },
        subject: { type: "string", description: "Plain-text email subject, at most 150 characters." },
        body: { type: "string", description: "Plain-text email body without markdown, at most 3000 characters." },
      },
      required: ["recipient", "subject", "body"],
      additionalProperties: false,
    },
    validate: (value) => validateDraftEmail(value),
    describe: (draft) => `I've drafted an email to ${draft.recipient}. Say send to send it, or tell me what to change.`,
  },
  {
    name: "call_contact",
    mode: "client",
    confirm: true,
    prompt: "To start a phone call, call call_contact with the contact's name, never a phone number. You cannot dial, speak on the call, or hang up; the phone is handed to the user after they confirm.",
    when: ({ message }) => /\b(?:call|phone|ring|dial)\b/i.test(message),
    description: "Hand a phone call to the user's own phone. The user must confirm first, and SPECTRA never speaks on the call.",
    parameters: {
      type: "object",
      properties: {
        contact: { type: "string", description: "The contact's name, never a phone number." },
      },
      required: ["contact"],
      additionalProperties: false,
    },
    validate: (value) => validateCallContact(value && value.contact),
    describe: (call) => `Shall I call ${call.contact}?`,
  },
  {
    name: "pc_action",
    mode: "client",
    confirm: true,
    needsPc: true,
    prompt: "To control the user's PC, use the provided target names for configured apps, folders, and site aliases. For any other website the user asks to open, call pc_action with action `open_url` and put its http or https address in `url`. For type_text and clipboard_copy, put the text in `text`. You cannot run any action yourself; the user must confirm.",
    when: ({ message }) => /\b(?:open|launch|start|visit|browse|navigate|go\s+to|close|quit|exit|play|pause|next|previous|skip|volume|mute|lock|show|brightness|dim|brighter|microphone|mic|type|write|paste|copy|clipboard|desktop|window|minimi[sz]e|shut(?:\s+down)?|restart|reboot)\b/i.test(message),
    description: "Propose one PC action. The user must confirm it before it can run. Supply a target for open_app, close_app, open_folder and open_site; supply an http or https URL for open_url; supply text for type_text and clipboard_copy.",
    parameters: null, // built per request from the helper's capabilities
    validate: (value, context) => validatePcAction(value, context.capabilities),
    describe: (action) => {
      const target = action.url || (action.target
        ? action.target.replace(/[_-]+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
        : "");
      return PC_ACTION_QUESTIONS[action.action](target, action.text);
    },
  },
  {
    name: "calculate",
    mode: "server",
    confirm: false,
    prompt: "For arithmetic, call calculate with the expression instead of working it out yourself. It handles + - * / % ^ and parentheses.",
    when: ({ message }) => /\d\s*[-+*/%^×÷]\s*\d|\b(?:calculate|compute|what is|how much is)\b/i.test(message),
    description: "Evaluate one arithmetic expression exactly. Use for any sum where an exact number matters.",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "The arithmetic only, for example (18*7)+4 or 2^10." },
      },
      required: ["expression"],
      additionalProperties: false,
    },
    validate: (value) => {
      if (!value || typeof value.expression !== "string") return null;
      const result = calculate(value.expression);
      return result === null ? null : { expression: value.expression.trim().slice(0, MAX_EXPRESSION_LENGTH), result };
    },
    run: (args) => `That comes to ${formatNumber(args.result)}.`,
  },
  {
    name: "convert",
    mode: "server",
    confirm: false,
    prompt: "For unit conversions, call convert with a number and canonical units (km, mi, kg, lb, c, f, gb, h and so on). Do not convert in your head.",
    when: ({ message }) => /\d/.test(message) && /\b(?:convert|in|to|into)\b/i.test(message),
    description: "Convert a value between compatible units: length, mass, volume, speed, data, time, temperature.",
    parameters: {
      type: "object",
      properties: {
        value: { type: "number", description: "The amount to convert." },
        from: { type: "string", enum: UNIT_NAMES, description: "The unit to convert from." },
        to: { type: "string", enum: UNIT_NAMES, description: "The unit to convert to." },
      },
      required: ["value", "from", "to"],
      additionalProperties: false,
    },
    validate: (value) => {
      if (!value || typeof value !== "object") return null;
      const converted = convertUnits(Number(value.value), value.from, value.to);
      return converted ? { ...converted, original: Number(value.value) } : null;
    },
    run: (args) => {
      const from = UNITS[args.fromUnit].spoken;
      const to = UNITS[args.toUnit].spoken;
      return `${formatNumber(args.original)} ${from} is ${formatNumber(args.value)} ${to}.`;
    },
  },
  {
    name: "set_timer",
    mode: "client",
    confirm: false,
    prompt: "To set a timer or countdown, call set_timer with the number of seconds and a short label. It runs in the user's browser and only while the page is open.",
    when: ({ message }) => /\b(?:timer|countdown|remind me in|set an alarm|alarm for)\b/i.test(message),
    description: "Start a countdown in the browser that announces itself when it ends. Maximum three hours.",
    parameters: {
      type: "object",
      properties: {
        seconds: { type: "number", description: "How long the timer should run, in seconds." },
        label: { type: "string", description: "A short label, for example tea or stretch." },
      },
      required: ["seconds"],
      additionalProperties: false,
    },
    validate: (value) => validateTimer(value),
    describe: (timer) => timer.label
      ? `Timer set for ${formatDuration(timer.seconds)} for ${timer.label}.`
      : `Timer set for ${formatDuration(timer.seconds)}.`,
  },
];

// Calendar writes are client tools like email: the model proposes, the browser shows
// a card, and only a confirmed card reaches /api/calendar. They are never offered when
// the deployment only has an API key, because an API key cannot write.
TOOLS.push(
  {
    name: "calendar_create",
    mode: "client",
    confirm: true,
    prompt:
      "To add an event to the user's Google Calendar, call calendar_create with a title, the date as YYYY-MM-DD, " +
      "and times as HH:MM on a 24-hour clock. Leave both times out for an all-day event. You cannot add it yourself; " +
      "the user must confirm the card first.",
    when: ({ message }) =>
      /\b(?:add|create|schedule|book|put|set\s+up|new|remind)\b/i.test(message) &&
      /\b(?:calendar|appointment|meeting|event)\b/i.test(message),
    description: "Propose one new Google Calendar event. The user must confirm it before it is created.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "The event title, for example Dentist." },
        date: { type: "string", description: "The day of the event, as YYYY-MM-DD." },
        start: { type: "string", description: "Start time as HH:MM, for example 14:00. Omit both times for an all-day event." },
        end: { type: "string", description: "End time as HH:MM. One hour after the start when omitted." },
        location: { type: "string", description: "Where it happens, optional." },
        description: { type: "string", description: "A short note for the event, optional." },
      },
      required: ["title", "date"],
      additionalProperties: false,
    },
    validate: (value) => validateCreateEvent(value),
    describe: (event) => describeCreate(event),
  },
  {
    name: "calendar_delete",
    mode: "client",
    confirm: true,
    prompt:
      "To cancel or delete an event on the user's Google Calendar, call calendar_delete with the event title exactly " +
      "as it appeared in the agenda, and the date as YYYY-MM-DD when it is known. You cannot delete it yourself; " +
      "the user must confirm the card first.",
    when: ({ message }) =>
      /\b(?:cancel|delete|remove)\b/i.test(message) &&
      /\b(?:calendar|appointment|meeting|event|agenda)\b/i.test(message),
    description: "Propose deleting one Google Calendar event by title. The user must confirm it before it is deleted.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "The event title exactly as it appeared, for example Dentist." },
        date: { type: "string", description: "The day it is on, as YYYY-MM-DD, when known." },
      },
      required: ["title"],
      additionalProperties: false,
    },
    validate: (value) => validateDeleteEvent(value),
    describe: (event) => describeDelete(event),
  },
);

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/**
 * The tools worth offering for this turn, in registry order. `when` keeps the
 * schema list small: a model given every tool every turn gets chattier and slower.
 */
function selectTools({ message, hasPcCapabilities, capabilities }) {
  const context = { message, capabilities };
  return TOOLS.filter((tool) => {
    if (tool.needsPc && !hasPcCapabilities) return false;
    // A calendar API key cannot write, so the write tools are never offered then.
    if ((tool.name === "calendar_create" || tool.name === "calendar_delete") && !canWriteCalendar()) return false;
    if (tool.name === "pc_action" && !capabilities.controls.length &&
        !capabilities.apps.length && !capabilities.folders.length && !capabilities.sites.length) {
      return false;
    }
    return tool.when(context);
  });
}

/** OpenAI-style tool definitions for the selected entries. */
function toolSchemas(selected, capabilities) {
  return selected.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.name === "pc_action" ? buildPcActionSchema(capabilities) : tool.parameters,
    },
  }));
}

/** The system-prompt sentences for the selected tools only. */
function toolPrompts(selected) {
  return selected.map((tool) => tool.prompt).join("\n");
}

module.exports = {
  TOOLS,
  TOOLS_BY_NAME,
  OFFLINE_MESSAGE,
  PC_ACTIONS,
  PC_ACTION_TARGETS,
  PC_TEXT_ACTIONS,
  PC_URL_ACTIONS,
  TIMER_MAX_SECONDS,
  calculate,
  convertUnits,
  formatDuration,
  formatNumber,
  normalizeUnit,
  sanitizePcCapabilities,
  selectTools,
  toolPrompts,
  toolSchemas,
  validateCallContact,
  validateDraftEmail,
  validatePcAction,
  validatePcActionUrl,
  validateTimer,
};
