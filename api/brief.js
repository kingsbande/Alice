// The daily brief and timed reminders, in one function so the deployment stays
// inside the Hobby plan's twelve-function limit.
//
//   GET  /api/brief                    -> { available, shared, reminders }   (app)
//   POST /api/brief  { text }          -> remember "remind me at 4pm to call"  (app)
//   POST /api/brief  { text, dueAt }   -> the same, with the time already chosen
//   POST /api/brief?action=due         -> claim what is due now, for the open app
//   DELETE /api/brief?id=…             -> drop one reminder
//
//   GET  /api/brief?cron=brief         -> email the brief, then any due reminders
//   GET  /api/brief?cron=due           -> email any due reminders only
//
// The cron calls are guarded by CRON_SECRET, not the access code, because Vercel
// sends them with no browser and no device id. Hobby runs a cron only once a day,
// so the app also asks for due reminders while it is open; a free scheduler can
// call ?cron=due more often if the email has to arrive on time.

const { timingSafeEqual } = require("crypto");
const { checkAccess } = require("../lib/auth.js");
const { isRedisConfigured } = require("../lib/redis.js");
const { isSharedMemory, isValidDeviceId, resolveScope } = require("../lib/memory.js");
const {
  addReminder,
  claimDueReminders,
  deleteReminder,
  listReminders,
  parseReminderRequest,
} = require("../lib/reminders.js");
const { deliverDueReminders, sendDailyBrief } = require("../lib/brief.js");

function parseBody(req) {
  const body = req.body;
  if (body && typeof body === "object" && !Array.isArray(body)) return body;
  if (typeof body === "string" && body.trim()) {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function readDeviceId(req) {
  const value = req.headers?.["x-alice-device"];
  return typeof value === "string" && isValidDeviceId(value.trim()) ? value.trim() : "";
}

// A constant-time check of the bearer secret Vercel sends for cron runs.
function checkCronSecret(req) {
  const secret = typeof process.env.CRON_SECRET === "string" ? process.env.CRON_SECRET.trim() : "";
  if (!secret) return { ok: false, error: "CRON_SECRET is not set on the server." };

  const header = typeof req.headers?.authorization === "string" ? req.headers.authorization : "";
  const provided = header.replace(/^Bearer\s+/i, "").trim();
  const expected = Buffer.from(secret, "utf8");
  const candidate = Buffer.from(provided, "utf8");
  const sameLength = candidate.length === expected.length;
  const matches = timingSafeEqual(expected, sameLength ? candidate : Buffer.alloc(expected.length)) && sameLength;
  return matches ? { ok: true } : { ok: false, error: "Invalid cron secret." };
}

async function runCron(req, res, mode) {
  const check = checkCronSecret(req);
  if (!check.ok) return res.status(401).json({ error: check.error });

  // No browser and no device id here, so the run has to name one shared scope.
  const scope = resolveScope("");
  if (!scope) {
    return res.status(400).json({
      error: "Set SPECTRA_MEMORY_ID so the scheduled run knows whose reminders to read.",
    });
  }

  try {
    const result = { mode, brief: null, reminders: null };
    if (mode !== "due") {
      result.brief = await sendDailyBrief({ scope });
    }
    result.reminders = await deliverDueReminders({ scope });
    return res.status(200).json(result);
  } catch (error) {
    console.warn(`[alice brief] cron failed: ${error.name === "AbortError" ? "timeout" : "error"}`);
    return res.status(502).json({ error: "The brief could not be sent just now." });
  }
}

module.exports = async (req, res) => {
  const cronQuery = typeof req.query?.cron === "string" ? req.query.cron.trim() : "";
  const hasCronHeader = typeof req.headers?.authorization === "string" && /^Bearer\s+/i.test(req.headers.authorization);
  if (cronQuery || hasCronHeader) {
    const mode = cronQuery === "due" ? "due" : "brief";
    return runCron(req, res, mode);
  }

  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  const deviceId = readDeviceId(req);
  if (!deviceId) return res.status(400).json({ error: "Missing or invalid device id." });

  const scope = resolveScope(deviceId);
  const shared = isSharedMemory();
  if (!isRedisConfigured()) {
    return res.status(200).json({ available: false, shared, reminders: [] });
  }

  const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";

  try {
    if (method === "GET") {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ available: true, shared, reminders: await listReminders(scope) });
    }

    if (method === "POST") {
      if (req.query?.action === "due") {
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).json({ available: true, shared, due: await claimDueReminders(scope) });
      }

      const body = parseBody(req);
      let text = typeof body.text === "string" ? body.text : "";
      let dueAt = Number(body.dueAt);

      if (!Number.isFinite(dueAt)) {
        const parsed = parseReminderRequest(text);
        if (parsed.error) return res.status(400).json({ error: parsed.error });
        text = parsed.text;
        dueAt = parsed.dueAt;
      }

      const reminder = await addReminder(scope, text, dueAt);
      if (!reminder) {
        return res.status(400).json({ error: "That reminder could not be saved. Check the wording and the time." });
      }
      return res.status(200).json({ available: true, shared, reminder, reminders: await listReminders(scope) });
    }

    if (method === "DELETE") {
      const id = typeof req.query?.id === "string" ? req.query.id : "";
      if (!id) return res.status(400).json({ error: "Choose a reminder to remove." });
      const removed = await deleteReminder(scope, id);
      if (!removed) return res.status(404).json({ error: "There is no such reminder." });
      return res.status(200).json({ available: true, shared, reminders: await listReminders(scope) });
    }

    res.setHeader("Allow", "GET, POST, DELETE");
    return res.status(405).json({ error: "Unsupported method." });
  } catch (error) {
    console.warn(`[alice brief] request failed: ${error.name === "AbortError" ? "timeout" : "error"}`);
    if (method === "GET") {
      return res.status(200).json({ available: false, shared, reminders: [] });
    }
    return res.status(503).json({ available: false, error: "Reminders are unavailable right now." });
  }
};
