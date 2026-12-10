// The daily brief and the reminder delivery that share the one cron run.
//
// A brief is plain text: the date, the weather, the next 24 hours of calendar,
// and any reminders still waiting. Every part is optional, and a part that fails
// (calendar not set up, weather service down) becomes one honest line instead of
// an empty message.

const { isCalendarConfigured, listEvents, timeZone } = require("./calendar.js");
const { formatDueAt, listReminders } = require("./reminders.js");
const { isMailConfigured, normalizeAddress, sendMail } = require("./mail.js");

const WEATHER_TIMEOUT_MS = 4000;
const MAX_EVENTS_IN_BRIEF = 6;
const WEATHER_CODES = {
  0: "clear sky",
  1: "mostly clear",
  2: "some cloud",
  3: "cloudy",
  45: "fog",
  48: "icy fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "freezing rain",
  67: "freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light showers",
  81: "showers",
  82: "heavy showers",
  85: "light snow showers",
  86: "snow showers",
  95: "a thunderstorm",
  96: "a thunderstorm with hail",
  99: "a heavy thunderstorm with hail",
};

function env(name) {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function briefLocation() {
  return env("BRIEF_LOCATION") || env("PLACES_DEFAULT_LOCATION");
}

// The brief goes to the deployment's own mailbox unless BRIEF_EMAIL_TO says
// otherwise, so a cron run cannot post to an address someone typed in.
function briefRecipient() {
  const explicit = normalizeAddress(env("BRIEF_EMAIL_TO"));
  if (explicit) return explicit;
  return normalizeAddress(env("SMTP_USER"));
}

async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEATHER_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readWeather(place, zone) {
  if (!place) return "";
  const where = await fetchJson(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1&language=en&format=json`,
  );
  const hit = where?.results?.[0];
  if (!hit || !Number.isFinite(hit.latitude) || !Number.isFinite(hit.longitude)) return "";

  const query = new URLSearchParams({
    latitude: String(hit.latitude),
    longitude: String(hit.longitude),
    current: "temperature_2m,weather_code",
    daily: "temperature_2m_max,temperature_2m_min,precipitation_probability_max",
    timezone: zone,
    forecast_days: "1",
  });
  const data = await fetchJson(`https://api.open-meteo.com/v1/forecast?${query}`);
  if (!data || !data.current) return "";

  const now = Math.round(Number(data.current.temperature_2m));
  const code = Number(data.current.weather_code);
  const parts = [`${now}°C now, ${WEATHER_CODES[code] || "no detail"}`];
  const high = Number(data.daily?.temperature_2m_max?.[0]);
  const low = Number(data.daily?.temperature_2m_min?.[0]);
  const rain = Number(data.daily?.precipitation_probability_max?.[0]);
  if (Number.isFinite(high) && Number.isFinite(low)) parts.push(`high ${Math.round(high)}, low ${Math.round(low)}`);
  if (Number.isFinite(rain)) parts.push(`${Math.round(rain)}% chance of rain`);

  return `Weather — ${hit.name}: ${parts.join("; ")}.`;
}

function dateLine(now, zone) {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(now));
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hour12: false }).format(new Date(now)));
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  return `${greeting}. It is ${formatted}.`;
}

async function readAgenda(now) {
  if (!isCalendarConfigured()) return "Calendar is not set up, so no events.";
  const agenda = await listEvents({ start: new Date(now), end: new Date(now + 86400000) });
  if (!agenda) return "The calendar could not be read just now.";
  const events = agenda.events.slice(0, MAX_EVENTS_IN_BRIEF);
  if (!events.length) return "No calendar events in the next 24 hours.";
  return `Next 24 hours: ${events.map((event) => `${event.when} — ${event.title}`).join("; ")}.`;
}

async function buildBriefText({ scope, now = Date.now() } = {}) {
  const zone = timeZone();
  const lines = [dateLine(now, zone)];

  const weather = await readWeather(briefLocation(), zone);
  if (weather) lines.push(weather);

  lines.push(await readAgenda(now));

  const waiting = (await listReminders(scope)).slice(0, 5);
  if (waiting.length) {
    lines.push(`Reminders: ${waiting.map((item) => `${formatDueAt(item.dueAt, zone)} — ${item.text}`).join("; ")}.`);
  }

  lines.push("Reply in the app if you want to change anything.");
  return lines.join("\n\n");
}

function briefSubject(now = Date.now()) {
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: timeZone(), weekday: "short", day: "numeric", month: "short" }).format(new Date(now));
  return `SPECTRA brief — ${day}`;
}

async function sendReminderEmail(reminder, to) {
  await sendMail({
    to,
    subject: `Reminder: ${reminder.text}`.slice(0, 150),
    text: [
      reminder.text,
      "",
      `Due ${formatDueAt(reminder.dueAt)}.`,
      "Sent by SPECTRA.",
    ].join("\n"),
  });
}

// Claims what is due and emails each one. Returns the claimed reminders so the
// caller can report them, even when email is not configured.
async function deliverDueReminders({ scope, now = Date.now() } = {}) {
  const { claimDueReminders } = require("./reminders.js");
  const claimed = await claimDueReminders(scope, now);
  if (!claimed.length) return { claimed: [], sent: 0, failed: 0 };

  const to = briefRecipient();
  const canMail = Boolean(to) && isMailConfigured();
  let sent = 0;
  let failed = 0;

  for (const reminder of claimed) {
    if (!canMail) break;
    try {
      await sendReminderEmail(reminder, to);
      sent += 1;
    } catch {
      failed += 1;
    }
  }

  return { claimed, sent, failed };
}

async function sendDailyBrief({ scope, now = Date.now() } = {}) {
  const text = await buildBriefText({ scope, now });
  const to = briefRecipient();

  if (!to || !isMailConfigured()) {
    return { sent: false, reason: "Email is not set up, so the brief could not be sent.", text };
  }

  await sendMail({ to, subject: briefSubject(now), text });
  return { sent: true, text };
}

module.exports = {
  briefLocation,
  briefRecipient,
  buildBriefText,
  deliverDueReminders,
  sendDailyBrief,
};
