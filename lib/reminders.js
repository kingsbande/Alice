// Timed reminders for SPECTRA: "remind me at 4pm to call Mr Banda".
//
// A reminder is a member of one Redis sorted set per memory scope, scored by its
// due time. A due reminder is claimed with ZREM before anything is sent, so two
// callers that wake up at the same moment cannot both deliver it.

const { command, isRedisConfigured } = require("./redis.js");
const { timeZone } = require("./calendar.js");

const KEY_PREFIX = "alice:v1";
const MAX_REMINDERS = 50;
const MAX_TEXT = 160;
const MAX_AHEAD_DAYS = 366;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/i;
const CLOCK_PATTERN = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i;
const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;

function remindersKey(scope) {
  return `${KEY_PREFIX}:${scope}:reminders`;
}

function sanitizeReminderText(value) {
  if (typeof value !== "string") return "";
  const text = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (text.length < 2) return "";
  if (EMAIL_PATTERN.test(text) || URL_PATTERN.test(text)) return "";
  return [...text].slice(0, MAX_TEXT).join("").trim();
}

function newReminderId() {
  return `rem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// A fixed key order keeps the member string stable, which ZREM needs.
function serializeReminder(reminder) {
  return JSON.stringify({
    id: reminder.id,
    text: reminder.text,
    dueAt: reminder.dueAt,
    createdAt: reminder.createdAt,
  });
}

function parseReminder(member) {
  let parsed;
  try {
    parsed = JSON.parse(member);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const text = typeof parsed.text === "string" ? parsed.text : "";
  const dueAt = Number(parsed.dueAt);
  if (!text || !Number.isFinite(dueAt)) return null;
  return {
    id: typeof parsed.id === "string" ? parsed.id : newReminderId(),
    text,
    dueAt,
    createdAt: Number.isFinite(parsed.createdAt) ? parsed.createdAt : dueAt,
  };
}

/* ---------- clock and zone ---------- */

function zoneParts(date, zone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(date);
  const got = {};
  for (const part of parts) if (part.type !== "literal") got[part.type] = part.value;
  return {
    year: Number(got.year),
    month: Number(got.month),
    day: Number(got.day),
    hour: Number(got.hour) % 24,
    minute: Number(got.minute),
  };
}

function zoneOffsetMs(date, zone) {
  const parts = zoneParts(date, zone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return asUtc - Math.floor(date.getTime() / MINUTE_MS) * MINUTE_MS;
}

// A wall-clock time in `zone`, as an epoch. Two passes settle the offset across
// a daylight-saving change.
function zonedEpoch(zone, year, month, day, hour, minute) {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  let epoch = naive - zoneOffsetMs(new Date(naive), zone);
  epoch = naive - zoneOffsetMs(new Date(epoch), zone);
  return epoch;
}

function shiftDay(parts, days) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function formatDueAt(dueAt, zone = timeZone()) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(dueAt));
}

/* ---------- reading the phrase ---------- */

// Turns "in 20 minutes", "at 4pm", "tomorrow at 9" into an epoch. Anything it
// does not understand becomes a short sentence telling the user what to say.
function parseWhen(phrase, { now = Date.now(), zone = timeZone() } = {}) {
  const clean = String(phrase || "").toLowerCase().replace(/[.,!]+$/, "").trim();
  if (!clean) return { error: 'Say when: "in 20 minutes", "at 4pm", or "tomorrow at 9".' };

  const relative = /^in\s+(\d{1,3})\s*(minutes?|mins?|hours?|hrs?|h|days?)$/.exec(clean);
  if (relative) {
    const count = Number(relative[1]);
    const unit = relative[2];
    const step = unit.startsWith("min") ? MINUTE_MS : unit.startsWith("d") ? DAY_MS : HOUR_MS;
    if (!count) return { error: "Give me more than zero minutes." };
    return { dueAt: now + count * step };
  }

  let days = null;
  let clockText = clean;
  if (/^tomorrow\b/.test(clean)) {
    days = 1;
    clockText = clean.replace(/^tomorrow\b\s*/, "").replace(/^at\s+/, "");
  } else if (/^today\b/.test(clean)) {
    days = 0;
    clockText = clean.replace(/^today\b\s*/, "").replace(/^at\s+/, "");
  } else {
    clockText = clean.replace(/^at\s+/, "");
  }

  const today = zoneParts(new Date(now), zone);
  if (!clockText) {
    if (days === 1) {
      const day = shiftDay(today, 1);
      return { dueAt: zonedEpoch(zone, day.year, day.month, day.day, 9, 0) };
    }
    return { error: 'Say when: "in 20 minutes", "at 4pm", or "tomorrow at 9".' };
  }

  const clock = CLOCK_PATTERN.exec(clockText);
  if (!clock) return { error: 'I could not read that time. Try "at 4pm" or "in 30 minutes".' };

  let hour = Number(clock[1]);
  const minute = Number(clock[2] || 0);
  const meridiem = clock[3] ? clock[3].toLowerCase() : "";
  if (minute > 59) return { error: "That minute does not exist. Try again with a time like 4:30pm." };
  if (meridiem) {
    if (hour < 1 || hour > 12) return { error: "With am or pm, the hour must be 1 to 12." };
    hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
  } else if (hour > 23) {
    return { error: "That hour does not exist. Try again with a time like 16:00." };
  }

  // Without am or pm, take the first of the two sensible readings that is still
  // ahead: 4 means 04:00 or 16:00, whichever comes next.
  const hours = meridiem || hour > 12 ? [hour] : hour === 0 || hour === 12 ? [hour] : [hour, hour + 12];

  if (days !== null) {
    const day = shiftDay(today, days);
    for (const candidateHour of hours) {
      if (candidateHour > 23) continue;
      const dueAt = zonedEpoch(zone, day.year, day.month, day.day, candidateHour, minute);
      if (dueAt > now) return { dueAt };
    }
    return { error: "That time has already passed today. Try tomorrow." };
  }

  for (const dayShift of [0, 1]) {
    const day = shiftDay(today, dayShift);
    for (const candidateHour of hours) {
      if (candidateHour > 23) continue;
      const dueAt = zonedEpoch(zone, day.year, day.month, day.day, candidateHour, minute);
      if (dueAt > now) return { dueAt };
    }
  }
  return { error: "I could not find a time ahead. Try again with a day and a time." };
}

// "remind me <when> to <what>". Returns { text, dueAt } or { error }.
function parseReminderRequest(value, options = {}) {
  const clean = String(value || "").normalize("NFC").replace(/\s+/g, " ").trim();
  const rest = clean.replace(/^remind\s+me\s+/i, "").trim();
  if (rest === clean || !rest) {
    return { error: 'Start with "remind me", like "remind me at 4pm to call Mr Banda".' };
  }

  // "remind me at 4pm to" names a time but no subject.
  if (/\s+to$/i.test(rest)) {
    return { error: "Tell me what to remind you about, in a few plain words." };
  }

  const cut = rest.search(/\s+to\s+/i);
  if (cut < 0) return { error: 'Say when and what: "remind me at 4pm to call Mr Banda".' };

  const when = rest.slice(0, cut).trim();
  const what = rest.slice(cut).replace(/^\s+to\s+/i, "").trim();
  const text = sanitizeReminderText(what);
  if (!text) {
    return { error: "Tell me what to remind you about, in a few plain words." };
  }

  const parsed = parseWhen(when, options);
  if (parsed.error) return parsed;

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  if (parsed.dueAt <= now) return { error: "That time has already passed. Try a later one." };
  if (parsed.dueAt > now + MAX_AHEAD_DAYS * DAY_MS) {
    return { error: "That is too far ahead. Keep reminders inside a year." };
  }

  return { text, dueAt: parsed.dueAt };
}

/* ---------- storage ---------- */

async function readMembers(scope) {
  const members = await command(["ZRANGE", remindersKey(scope), "0", "-1"]);
  return Array.isArray(members) ? members.filter((item) => typeof item === "string") : [];
}

async function listReminders(scope) {
  if (!scope || !isRedisConfigured()) return [];
  try {
    const reminders = (await readMembers(scope)).map(parseReminder).filter(Boolean);
    return reminders.sort((a, b) => a.dueAt - b.dueAt);
  } catch {
    return [];
  }
}

// Adds one reminder. Null means it was not stored (bad text, bad time, no store).
async function addReminder(scope, text, dueAt) {
  const clean = sanitizeReminderText(text);
  const at = Number(dueAt);
  if (!scope || !clean || !Number.isFinite(at) || !isRedisConfigured()) return null;
  if (at <= Date.now() || at > Date.now() + MAX_AHEAD_DAYS * DAY_MS) return null;

  const key = remindersKey(scope);
  const total = Number(await command(["ZCARD", key])) || 0;
  if (total >= MAX_REMINDERS) {
    // Drop the oldest due ones first so the set never grows without a limit.
    const overflow = Math.min(total - MAX_REMINDERS + 1, MAX_REMINDERS);
    const oldest = await command(["ZRANGE", key, "0", String(overflow - 1)]);
    if (Array.isArray(oldest) && oldest.length) await command(["ZREM", key, ...oldest]);
  }

  const reminder = { id: newReminderId(), text: clean, dueAt: at, createdAt: Date.now() };
  await command(["ZADD", key, String(at), serializeReminder(reminder)]);
  return reminder;
}

async function deleteReminder(scope, id) {
  if (!scope || !id) return false;
  const members = await readMembers(scope);
  const match = members.find((member) => parseReminder(member)?.id === id);
  if (!match) return false;
  return Number(await command(["ZREM", remindersKey(scope), match])) > 0;
}

// Claims every reminder that is due now: each one is removed before it is
// returned, so it can only be delivered once.
async function claimDueReminders(scope, now = Date.now()) {
  if (!scope || !isRedisConfigured()) return [];
  const key = remindersKey(scope);
  const members = await command(["ZRANGEBYSCORE", key, "-inf", String(now)]);
  if (!Array.isArray(members) || !members.length) return [];

  const claimed = [];
  for (const member of members) {
    if (typeof member !== "string") continue;
    const removed = Number(await command(["ZREM", key, member]));
    if (removed === 1) {
      const reminder = parseReminder(member);
      if (reminder) claimed.push(reminder);
    }
  }
  return claimed.sort((a, b) => a.dueAt - b.dueAt);
}

module.exports = {
  MAX_REMINDERS,
  MAX_TEXT,
  addReminder,
  claimDueReminders,
  deleteReminder,
  formatDueAt,
  listReminders,
  parseReminderRequest,
  parseWhen,
  sanitizeReminderText,
  timeZone,
};
