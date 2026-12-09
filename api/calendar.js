// The user's Google Calendar: read the agenda, and add or cancel one event.
//
// Reads are free to repeat; writes only ever happen because a card was confirmed in
// the browser, and the browser is the only caller that sends `create` or `delete`.
// Every response is no-store: a schedule fetched a minute ago is not the current one.
const { checkAccess } = require("../lib/auth.js");
const {
  buildCalendarMessage,
  buildCalendarSetupMessage,
  buildCalendarWriteSetupMessage,
  canWriteCalendar,
  createEvent,
  deleteEvent,
  isCalendarConfigured,
  isValidEventId,
  listEvents,
  readRequest,
  summarizeAgendaForTool,
  validateCreateEvent,
  validateDeleteEvent,
} = require("../lib/calendar.js");

// The action comes from the body only; anything unrecognised is a list, because a
// read is the harmless default.
function readAction(body) {
  const action = typeof body?.action === "string" ? body.action.trim().toLowerCase() : "";
  return action || "list";
}

module.exports = async (req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  const action = readAction(req.body);

  if (!isCalendarConfigured()) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(503).json({
      error: "calendar_not_configured",
      message: "Google Calendar is not connected.",
      summary: buildCalendarSetupMessage(),
    });
  }

  if (action === "create") {
    const event = validateCreateEvent(req.body);
    if (!event) {
      return res.status(400).json({
        error: "event",
        message: "Send a title, a date as YYYY-MM-DD, and either both times as HH:MM or neither.",
      });
    }
    if (!canWriteCalendar()) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(403).json({
        error: "calendar_read_only",
        message: "An API key cannot add events.",
        summary: buildCalendarWriteSetupMessage(),
      });
    }

    let created = null;
    try {
      created = await createEvent(event);
    } catch {
      created = null;
    }
    res.setHeader("Cache-Control", "no-store");
    if (!created) {
      return res.status(502).json({
        error: "calendar_write_failed",
        message: "The event was not added.",
      });
    }
    return res.status(200).json({ action: "create", created });
  }

  if (action === "delete") {
    const eventId = typeof req.body?.eventId === "string" ? req.body.eventId.trim() : "";
    if (!isValidEventId(eventId)) {
      return res.status(400).json({ error: "eventId", message: "Send the id of the event to delete." });
    }
    if (!canWriteCalendar()) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(403).json({
        error: "calendar_read_only",
        message: "An API key cannot delete events.",
        summary: buildCalendarWriteSetupMessage(),
      });
    }

    let deleted = null;
    try {
      deleted = await deleteEvent(eventId);
    } catch {
      deleted = null;
    }
    res.setHeader("Cache-Control", "no-store");
    if (!deleted) {
      return res.status(502).json({
        error: "calendar_write_failed",
        message: "The event was not deleted.",
      });
    }
    return res.status(200).json({ action: "delete", deleted });
  }

  const range = readRequest(req.body);
  let data = null;
  try {
    data = await listEvents(range);
  } catch {
    // A provider outage is not a server error: the caller is told plainly instead.
    data = null;
  }

  res.setHeader("Cache-Control", "no-store");
  if (!data) {
    return res.status(200).json({
      action: "list",
      range: range.label,
      timeZone: "",
      events: [],
      summary: summarizeAgendaForTool({ range }, null),
      prompt: buildCalendarMessage({ kind: "agenda", range }, null),
    });
  }

  return res.status(200).json({
    action: "list",
    range: range.label,
    start: range.start.toISOString(),
    end: range.end.toISOString(),
    timeZone: data.timeZone,
    events: data.events,
    summary: summarizeAgendaForTool({ range }, data),
    prompt: buildCalendarMessage({ kind: "agenda", range }, data),
  });
};

module.exports.readRequest = readRequest;
module.exports.readAction = readAction;
module.exports.setupMessage = buildCalendarSetupMessage;
module.exports.writeSetupMessage = buildCalendarWriteSetupMessage;
module.exports.isCalendarConfigured = isCalendarConfigured;
