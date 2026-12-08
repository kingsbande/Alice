// Google Calendar for SPECTRA: the agenda, and events the user explicitly confirms.
//
// One personal calendar. It is read and written with either:
//   OAuth refresh token  — GOOGLE_CALENDAR_CLIENT_ID + _CLIENT_SECRET + _REFRESH_TOKEN,
//                          which is what a private calendar needs; or
//   an API key           — GOOGLE_CALENDAR_API_KEY, which Google only allows for a
//                          calendar that is public on the web (and never for writes).
// Which one is configured is decided here, never by the browser.
//
// Writing is deliberate: create and delete take a fully validated event, and they only
// ever run from a card the user pressed, or a spoken yes the browser routed here. The
// model proposes; this module checks. Nothing is written from a model's word alone.
//
// The only thing cached between requests is the short-lived OAuth access token: a
// calendar changes while you look at it, and a stale "you are free at nine" is worse
// than a slow one. The routes send Cache-Control: no-store for the same reason.

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3/calendars";
// The routes allow 30s in vercel.json; a token exchange plus one calendar call must
// both fit, so each request gives up after 8s rather than running to the limit.
const TIMEOUT_MS = 8000;
const MAX_EVENTS = 10;
const MAX_LISTED = 6;
const MAX_TITLE = 160;
const MAX_LOCATION = 160;
const MAX_DESCRIPTION = 1000;
const DEFAULT_TIME_ZONE = "Africa/Blantyre";
const DEFAULT_RANGE_LABEL = "in the next seven days";
const EVENT_ID_PATTERN = /^[A-Za-z0-9_@.-]{1,300}$/;

let tokenCache = { value: "", expiresAt: 0 };

function env(name) {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function timeZone() {
  return env("GOOGLE_CALENDAR_TIME_ZONE") || DEFAULT_TIME_ZONE;
}

// Returns null when the deployment has no usable calendar credentials, so the
// caller can say the calendar is not set up instead of failing a request.
function readConfig() {
  const calendarId = env("GOOGLE_CALENDAR_ID") || "primary";
  const clientId = env("GOOGLE_CALENDAR_CLIENT_ID");
  const clientSecret = env("GOOGLE_CALENDAR_CLIENT_SECRET");
  const refreshToken = env("GOOGLE_CALENDAR_REFRESH_TOKEN");

  if (clientId && clientSecret && refreshToken) {
    return { mode: "oauth", calendarId, clientId, clientSecret, refreshToken };
  }

  const apiKey = env("GOOGLE_CALENDAR_API_KEY");
  if (apiKey) return { mode: "key", calendarId, apiKey };
  return null;
}

function isCalendarConfigured() {
  return Boolean(readConfig());
}

// An API key cannot write, so the write paths need the OAuth trio.
function canWriteCalendar() {
  const config = readConfig();
  return Boolean(config && config.mode === "oauth");
}

/* ---------- dates ---------- */

// Calendar arithmetic happens in the calendar's own time zone, not the server's:
// "today" means the user's today, and an 09:00 meeting is written 09:00.
function zonedParts(date, zone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(date);
  const pick = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
  return { year: pick("year"), month: pick("month"), day: pick("day"), hour: pick("hour"), minute: pick("minute") };
}

// How far the zone is ahead of UTC at that instant, in milliseconds.
function zoneOffsetMs(date, zone) {
  const parts = zonedParts(date, zone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  const floored = Math.floor(date.getTime() / 60000) * 60000;
  return asUtc - floored;
}

function dayStartFromParts(year, month, day, zone) {
  const asUtc = Date.UTC(year, month - 1, day);
  return new Date(asUtc - zoneOffsetMs(new Date(asUtc), zone));
}

function dayStart(date, zone) {
  const parts = zonedParts(date, zone);
  return dayStartFromParts(parts.year, parts.month, parts.day, zone);
}

// Adding days touches the calendar date first, so a daylight-saving change cannot
// move the boundary to the wrong day.
function dayShift(reference, days, zone) {
  const parts = zonedParts(reference, zone);
  return dayStartFromParts(parts.year, parts.month, parts.day + days, zone);
}

function weekdayOf(date, zone) {
  const parts = zonedParts(date, zone);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
}

const WEEKDAYS = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const MONTHS = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9,
  sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

function range(key, label, start, zone, days = 1) {
  return { key, label, start, end: dayShift(start, days, zone) };
}

/**
 * Turns a phrase like "today", "tomorrow", "next Tuesday" or "12 December" into a
 * bounded start/end pair. Returns null when the phrase is not a time at all, and a
 * default week when it is empty. `now` is injectable so the tests can pin a date.
 */
function parseWhen(input, now = new Date(), zone = timeZone()) {
  const today = dayStart(now, zone);
  const text = typeof input === "string" ? input.toLowerCase().replace(/\s+/g, " ").trim() : "";

  if (!text) return range("week", DEFAULT_RANGE_LABEL, today, zone, 7);

  if (/\b(?:today|tonight|this (?:morning|afternoon|evening))\b/.test(text)) {
    return range("today", "today", today, zone);
  }
  if (/\btomorrow\b/.test(text)) {
    return range("tomorrow", "tomorrow", dayShift(today, 1, zone), zone);
  }
  if (/\byesterday\b/.test(text)) return null;

  const inDays = /\bin (\d{1,2}) days?\b/.exec(text);
  if (inDays) {
    const days = Number(inDays[1]);
    if (!Number.isInteger(days) || days < 0 || days > 60) return null;
    return range(`in ${days}`, `in ${days} day${days === 1 ? "" : "s"}`, dayShift(today, days, zone), zone);
  }

  if (/\bnext week\b/.test(text)) {
    const weekday = weekdayOf(today, zone);
    const untilMonday = ((8 - weekday) % 7) || 7;
    const start = dayShift(today, untilMonday, zone);
    return range("next week", "next week", start, zone, 7);
  }
  if (/\bthis week\b/.test(text)) {
    // Monday to Monday, so a Sunday does not start the week on the wrong day.
    const weekday = weekdayOf(today, zone);
    const start = dayShift(today, -((weekday + 6) % 7), zone);
    return range("this week", "this week", start, zone, 7);
  }
  if (/\b(?:this )?weekend\b/.test(text)) {
    const weekday = weekdayOf(today, zone);
    const untilSaturday = weekday === 0 ? 0 : (6 - weekday + 7) % 7;
    const start = dayShift(today, untilSaturday, zone);
    return range("weekend", "this weekend", start, zone, weekday === 0 ? 1 : 2);
  }
  if (/\bnext seven days\b|\bnext 7 days\b|\bcoming week\b|\bcoming days\b/.test(text)) {
    return range("week", DEFAULT_RANGE_LABEL, today, zone, 7);
  }

  const weekdayMatch = /\b(?:next |this |on )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/.exec(text);
  if (weekdayMatch) {
    const target = WEEKDAYS[weekdayMatch[1]];
    const todayWeekday = weekdayOf(today, zone);
    let ahead = (target - todayWeekday + 7) % 7;
    if (/\bnext\b/.test(text) && ahead === 0) ahead = 7;
    const start = dayShift(today, ahead, zone);
    return range(weekdayMatch[1], weekdayMatch[1][0].toUpperCase() + weekdayMatch[1].slice(1), start, zone);
  }

  const monthNames = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join("|");
  const parts = zonedParts(today, zone);
  const numeric = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
  const dayMonth = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthNames})\\b`).exec(text);
  const monthDay = new RegExp(`\\b(${monthNames})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`).exec(text);

  let day = 0;
  let month = 0;
  let year = parts.year;
  if (numeric) {
    year = Number(numeric[1]);
    month = Number(numeric[2]);
    day = Number(numeric[3]);
  } else if (dayMonth) {
    day = Number(dayMonth[1]);
    month = MONTHS[dayMonth[2].slice(0, 3)] || MONTHS[dayMonth[2]] || 0;
  } else if (monthDay) {
    day = Number(monthDay[2]);
    month = MONTHS[monthDay[1].slice(0, 3)] || MONTHS[monthDay[1]] || 0;
  } else {
    return null;
  }

  if (!Number.isInteger(day) || !Number.isInteger(month) || day < 1 || day > 31 || month < 1 || month > 12) return null;
  let start = dayStartFromParts(year, month, day, zone);
  // A date with no year that has already passed means next year.
  if (!numeric && start.getTime() < today.getTime()) start = dayStartFromParts(year + 1, month, day, zone);
  const label = new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "numeric", month: "long" }).format(start);
  return range("date", label, start, zone);
}

function formatTime(iso, zone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatDay(date, zone) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
  }).format(date);
}

/* ---------- reading ---------- */

const READ_CUES = [
  /\b(?:my|the) (?:calendar|schedule|agenda|diary)\b/i,
  /\bwhat(?:'s| is)? (?:on|in) (?:my|the) (?:calendar|schedule|agenda)\b/i,
  /\bwhat have i got (?:on|in)\b/i,
  /\b(?:am i|are we) (?:free|busy)\b/i,
  /\bdo (?:i|we) have (?:any )?(?:meetings?|appointments?|events?|plans?)\b/i,
  /\b(?:my )?next (?:event|appointment|meeting)\b/i,
  /\bmy (?:next )?(?:meetings?|appointments?|events?)\b/i,
  /\bwhat(?:'s| is) (?:happening|going on) (?:today|tomorrow|this week)\b/i,
];

const WRITE_CUE = /\b(?:add|create|schedule|book|put|move|reschedule|cancel|delete|remove|invite|accept|decline)\b/i;

// Words that make it about the schedule even when no day is named.
const CORE_CUE = /\b(?:calendar|schedule|agenda|diary)\b|\b(?:am i|are we) (?:free|busy)\b|\bdo (?:i|we) have\b|\bnext appointment\b|\bwhat have i got\b/i;
const SCHEDULE_NOUN = /\b(?:calendar|schedule|agenda|diary|meetings?|appointments?|events?|lunch|dinner|plans?)\b/i;

/**
 * Recognises a question about the user's own schedule, for the chat context block.
 * A request to change the calendar is deliberately not claimed here: it goes to the
 * tool registry, where the browser shows a card and the user confirms it.
 */
function detectCalendarRequest(message) {
  if (typeof message !== "string" || !message.trim()) return null;
  if (!READ_CUES.some((pattern) => pattern.test(message))) return null;
  // "cancel my dentist appointment" is a write, not a request to read a day.
  if (WRITE_CUE.test(message) && SCHEDULE_NOUN.test(message)) return null;

  // A past day is not something to roll forward into a different question.
  if (/\byesterday\b/i.test(message)) return null;

  const when = parseWhen(message);
  if (when) return { kind: "agenda", range: when };
  if (CORE_CUE.test(message)) return { kind: "agenda", range: parseWhen("") };
  return null;
}

/** True for "add lunch tomorrow" and "cancel my dentist appointment". */
function detectCalendarWriteRequest(message) {
  if (typeof message !== "string" || !message.trim()) return false;
  return WRITE_CUE.test(message) && SCHEDULE_NOUN.test(message);
}

/* ---------- writing ---------- */

function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!text || text.length > maxLength) return "";
  return text;
}

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isClock(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function minutesOf(clock) {
  const [hours, minutes] = clock.split(":").map(Number);
  return hours * 60 + minutes;
}

function addHour(clock) {
  const total = Math.min(23 * 60 + 59, minutesOf(clock) + 60);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * A new event, checked field by field. The model supplies a wall-clock date and
 * times, not an instant: the zone is applied here, so a misunderstanding about
 * UTC cannot move an appointment by two hours.
 *
 * Nothing but the title and the date is required; without times it is an all-day
 * event, and a start time with no end gets one hour.
 */
function validateCreateEvent(value) {
  if (!value || typeof value !== "object") return null;

  const title = cleanText(value.title ?? value.summary, MAX_TITLE);
  if (title.length < 2) return null;

  const date = typeof value.date === "string" ? value.date.trim() : "";
  if (!isIsoDate(date)) return null;

  const location = cleanText(value.location, MAX_LOCATION);
  const description = cleanText(value.description, MAX_DESCRIPTION);

  const startText = typeof value.start === "string" ? value.start.trim() : "";
  let endText = typeof value.end === "string" ? value.end.trim() : "";
  if (!startText) {
    if (endText) return null;
    return { title, date, start: "", end: "", location, description, allDay: true };
  }
  if (!isClock(startText)) return null;
  if (!endText) endText = addHour(startText);
  if (!isClock(endText)) return null;
  if (minutesOf(endText) <= minutesOf(startText)) return null;

  return { title, date, start: startText, end: endText, location, description, allDay: false };
}

// A deletion names the event; the browser looks up its id from the live agenda, so
// an id never has to travel through the model.
function validateDeleteEvent(value) {
  if (!value || typeof value !== "object") return null;
  const title = cleanText(value.title ?? value.summary, MAX_TITLE);
  if (title.length < 2) return null;

  const date = typeof value.date === "string" ? value.date.trim() : "";
  if (date && !isIsoDate(date)) return null;
  return { title, date };
}

function describeCreate(event) {
  const when = event.allDay
    ? `${event.date}, all day`
    : `${event.date}, ${event.start} to ${event.end}`;
  const place = event.location ? ` at ${event.location}` : "";
  return `Shall I add "${event.title}" on ${when}${place}?`;
}

function describeDelete(event) {
  return event.date
    ? `Shall I delete "${event.title}" on ${event.date}?`
    : `Shall I delete "${event.title}"?`;
}

// The calendar day after a YYYY-MM-DD date, rolling over months and years.
function nextDate(date) {
  const [year, month, day] = date.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const pad = (number) => String(number).padStart(2, "0");
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

// RFC3339 in the calendar's own zone: "2026-12-08T14:00:00+02:00".
function zonedDateTime(date, clock, zone) {
  const [year, month, day] = date.split("-").map(Number);
  const [hours, minutes] = clock.split(":").map(Number);
  const naive = Date.UTC(year, month - 1, day, hours, minutes);
  const offset = zoneOffsetMs(new Date(naive), zone);
  const sign = offset < 0 ? "-" : "+";
  const total = Math.abs(Math.round(offset / 60000));
  const pad = (number) => String(number).padStart(2, "0");
  return `${date}T${clock}:00${sign}${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

/* ---------- provider ---------- */

async function fetchJson(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) {
      console.warn(`[alice calendar] request failed status=${response.status}`);
      return null;
    }
    if (response.status === 204) return {};
    return await response.json();
  } catch (error) {
    const reason = error.name === "AbortError" ? "timeout" : "network error";
    console.warn(`[alice calendar] request failed: ${reason}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// One access token at a time, reused until a minute before it expires.
async function getAccessToken(config) {
  if (tokenCache.value && tokenCache.expiresAt > Date.now() + 60000) return tokenCache.value;

  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
    grant_type: "refresh_token",
  });
  const data = await fetchJson(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!data || typeof data.access_token !== "string" || !data.access_token) return "";

  const lifetime = Number(data.expires_in);
  tokenCache = {
    value: data.access_token,
    expiresAt: Date.now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime * 1000 : 3000000),
  };
  return tokenCache.value;
}

// One authenticated call, with the credential mode decided from the environment.
async function calendarRequest(config, path, options = {}) {
  const url = new URL(`${CALENDAR_API}/${encodeURIComponent(config.calendarId)}${path}`);
  const headers = { ...(options.headers || {}) };
  if (config.mode === "oauth") {
    const token = await getAccessToken(config);
    if (!token) return null;
    headers.Authorization = `Bearer ${token}`;
  } else {
    url.searchParams.set("key", config.apiKey);
  }
  return fetchJson(url, { ...options, headers });
}

function normalizeEvent(item, zone) {
  const allDay = Boolean(item?.start?.date);
  const startIso = item?.start?.dateTime || (item?.start?.date ? `${item.start.date}T00:00:00Z` : "");
  const endIso = item?.end?.dateTime || (item?.end?.date ? `${item.end.date}T00:00:00Z` : "");
  const startAt = startIso ? new Date(startIso) : null;
  const endAt = endIso ? new Date(endIso) : null;

  let when = "";
  if (allDay) {
    when = "All day";
  } else if (startAt && !Number.isNaN(startAt.getTime())) {
    const from = formatTime(startIso, zone);
    const to = endAt && !Number.isNaN(endAt.getTime()) ? formatTime(endIso, zone) : "";
    const sameDay = startAt && endAt && formatDay(startAt, zone) === formatDay(endAt, zone);
    when = to && sameDay ? `${from}-${to}` : to ? `${from} (until ${formatDay(endAt, zone)} ${to})` : from;
    when = `${formatDay(startAt, zone)}, ${when}`;
  }

  return {
    // The id is what a confirmed delete acts on. It is returned to the browser only;
    // the prompt blocks below never mention it.
    id: typeof item?.id === "string" ? item.id.slice(0, 300) : "",
    title: String(item?.summary || "Untitled").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE),
    when: when.slice(0, 80),
    allDay,
    location: String(item?.location || "").replace(/\s+/g, " ").trim().slice(0, MAX_LOCATION),
    date: allDay ? String(item?.start?.date || "") : (startIso ? startIso.slice(0, 10) : ""),
  };
}

/**
 * Events between the range's bounds. Null means the calendar could not be read
 * (missing credentials, a rejected token, or a provider outage), never "empty".
 */
async function listEvents(when) {
  const config = readConfig();
  if (!config) return null;
  const window = when && when.start ? when : parseWhen("");

  const query = new URLSearchParams({
    timeMin: window.start.toISOString(),
    timeMax: window.end.toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: String(MAX_EVENTS),
  });
  const data = await calendarRequest(config, `/events?${query}`);
  if (!data || !Array.isArray(data.items)) return null;

  const zone = data.timeZone || timeZone();
  return { timeZone: zone, events: data.items.slice(0, MAX_EVENTS).map((item) => normalizeEvent(item, zone)) };
}

/** Creates one event from already-validated fields. Null means it was not created. */
async function createEvent(event) {
  const config = readConfig();
  if (!config || config.mode !== "oauth") return null;
  const zone = timeZone();

  const body = { summary: event.title };
  if (event.location) body.location = event.location;
  if (event.description) body.description = event.description;
  if (event.allDay) {
    // Google reads an all-day end date as exclusive: the same date on both ends is an
    // empty range it rejects, so a one-day event ends the day after it starts.
    body.start = { date: event.date };
    body.end = { date: nextDate(event.date) };
  } else {
    body.start = { dateTime: zonedDateTime(event.date, event.start, zone), timeZone: zone };
    body.end = { dateTime: zonedDateTime(event.date, event.end, zone), timeZone: zone };
  }

  const data = await calendarRequest(config, "/events", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!data || !data.id) return null;

  return {
    id: String(data.id).slice(0, 300),
    title: event.title,
    when: event.allDay
      ? `${event.date} (all day)`
      : `${event.date}, ${event.start} to ${event.end}`,
  };
}

// An id Google issued is letters, digits and a few separators; anything else is
// refused before it can be put in a path.
function isValidEventId(value) {
  return typeof value === "string" && EVENT_ID_PATTERN.test(value);
}

/** Deletes one event by its own id. Null means it was not deleted. */
async function deleteEvent(eventId) {
  const config = readConfig();
  if (!config || config.mode !== "oauth") return null;
  if (!isValidEventId(eventId)) return null;

  const data = await calendarRequest(config, `/events/${encodeURIComponent(eventId)}`, { method: "DELETE" });
  // A successful delete answers 204, which fetchJson turns into an empty object.
  return data === null ? null : { id: eventId };
}

/* ---------- prompts ---------- */

function eventLines(events) {
  return events
    .slice(0, MAX_LISTED)
    .map((event) => {
      const place = event.location ? ` (${event.location})` : "";
      return `- ${event.when}: ${event.title}${place}`;
    })
    .join("\n");
}

// Injected into the chat prompt, the same way the verse and web blocks are: the
// schedule is quoted, so the model has nothing to remember and nothing to invent.
function buildCalendarMessage(request, data) {
  if (!request || request.kind !== "agenda") return "";
  const label = request.range.label;

  if (!data) {
    return `The user asked what is on their calendar ${label}, but the calendar could not be read. Say you couldn't reach it rather than guessing at their schedule.`;
  }
  if (!data.events.length) {
    return `The user's Google Calendar has nothing scheduled ${label}. Say the day looks clear, and do not invent an appointment.`;
  }
  return (
    `Events on the user's Google Calendar ${label} (times in ${data.timeZone}):\n` +
    `${eventLines(data.events)}\n` +
    "Read them out in time order, keeping each title as written. Never invent an event, a time or a person that is not listed here. " +
    "To add one, call calendar_create; to cancel one, call calendar_delete. Both need the user's confirmation, so never say it is done until a tool says so."
  ).slice(0, 2000);
}

function buildCalendarSetupMessage() {
  return (
    "The user asked about their calendar, but no Google Calendar credentials are configured on the server. " +
    "Say the calendar isn't connected yet, and that GOOGLE_CALENDAR_CLIENT_ID, GOOGLE_CALENDAR_CLIENT_SECRET and " +
    "GOOGLE_CALENDAR_REFRESH_TOKEN need to be set (the refresh token comes from the one-time script in scripts/). " +
    "Do not guess at their schedule."
  );
}

function buildCalendarWriteSetupMessage() {
  return (
    "The user asked to change their calendar, but only a calendar API key is configured, and an API key cannot write. " +
    "Say that adding or deleting events needs the OAuth credentials: GOOGLE_CALENDAR_CLIENT_ID, " +
    "GOOGLE_CALENDAR_CLIENT_SECRET and GOOGLE_CALENDAR_REFRESH_TOKEN. Do not claim the change was made."
  );
}

// A live tool response is spoken from, so it stays short and plainly punctuated.
function summarizeAgendaForTool(request, data) {
  const label = request && request.range ? request.range.label : DEFAULT_RANGE_LABEL;

  if (!data) {
    return `The calendar could not be read for ${label}. Tell the user you couldn't reach it rather than guessing at their schedule.`;
  }
  if (!data.events.length) {
    return `Nothing is on the calendar ${label}. Say it looks clear, and do not invent an appointment.`;
  }
  const spoken = data.events
    .slice(0, MAX_LISTED)
    .map((event) => `${event.when}: ${event.title}${event.location ? ` at ${event.location}` : ""}`)
    .join("; ");
  return (
    `Calendar ${label}: ${spoken}. Read them in order, keeping each title as written, and never add an event that is not listed. ` +
    "Adding or deleting needs the calendar tools and the user's confirmation."
  ).slice(0, 1600);
}

/** Accepts { when: "tomorrow" } and, because a model may send another field, { range }. */
function readRequest(body) {
  for (const candidate of [body?.when, body?.range, body?.date]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > 80) continue;
    const when = parseWhen(candidate);
    if (when) return when;
  }
  return parseWhen("");
}

module.exports = {
  DEFAULT_RANGE_LABEL,
  TIMEOUT_MS,
  buildCalendarMessage,
  buildCalendarSetupMessage,
  buildCalendarWriteSetupMessage,
  canWriteCalendar,
  createEvent,
  deleteEvent,
  describeCreate,
  describeDelete,
  detectCalendarRequest,
  detectCalendarWriteRequest,
  isCalendarConfigured,
  isValidEventId,
  listEvents,
  parseWhen,
  readConfig,
  readRequest,
  summarizeAgendaForTool,
  timeZone,
  validateCreateEvent,
  validateDeleteEvent,
  nextDate,
  zonedDateTime,
};
