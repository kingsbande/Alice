const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const calendar = require("../lib/calendar.js");
const {
  buildCalendarMessage,
  buildCalendarSetupMessage,
  buildCalendarWriteSetupMessage,
  createEvent,
  deleteEvent,
  describeCreate,
  describeDelete,
  detectCalendarRequest,
  listEvents,
  parseWhen,
  readConfig,
  summarizeAgendaForTool,
  validateCreateEvent,
  validateDeleteEvent,
  zonedDateTime,
} = calendar;
const calendarRoute = require("../api/calendar.js");
const { selectTools } = require("../lib/tools.js");

const ZONE = "Africa/Blantyre";
const NOON_MONDAY = new Date("2026-12-07T10:00:00Z"); // 12:00 Monday in Blantyre

function dayCount(range) {
  return Math.round((range.end.getTime() - range.start.getTime()) / 86400000);
}

function isoDay(range) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(range.start);
}

function withEnv(values, run) {
  const previous = {};
  for (const [name, value] of Object.entries(values)) {
    previous[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const restore = () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };

  let result;
  try {
    result = run();
  } catch (error) {
    restore();
    throw error;
  }
  // The async cases must keep the environment until their body has finished.
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

function withoutCalendarConfig(run) {
  return withEnv({
    GOOGLE_CALENDAR_CLIENT_ID: undefined,
    GOOGLE_CALENDAR_CLIENT_SECRET: undefined,
    GOOGLE_CALENDAR_REFRESH_TOKEN: undefined,
    GOOGLE_CALENDAR_API_KEY: undefined,
  }, () => {
    for (const name of ["GOOGLE_CALENDAR_CLIENT_ID", "GOOGLE_CALENDAR_CLIENT_SECRET", "GOOGLE_CALENDAR_REFRESH_TOKEN", "GOOGLE_CALENDAR_API_KEY"]) {
      delete process.env[name];
    }
    return run();
  });
}

function withOauth(run) {
  return withoutCalendarConfig(() => {
    process.env.GOOGLE_CALENDAR_CLIENT_ID = "id";
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET = "secret";
    process.env.GOOGLE_CALENDAR_REFRESH_TOKEN = "refresh";
    return run();
  });
}

test("a day phrase becomes a bounded range in the calendar's own time zone", () => {
  const today = parseWhen("today", NOON_MONDAY, ZONE);
  assert.equal(today.label, "today");
  assert.equal(isoDay(today), "2026-12-07");
  assert.equal(dayCount(today), 1);

  const tomorrow = parseWhen("what is on tomorrow please", NOON_MONDAY, ZONE);
  assert.equal(tomorrow.label, "tomorrow");
  assert.equal(isoDay(tomorrow), "2026-12-08");

  const nextWeekday = parseWhen("next tuesday", NOON_MONDAY, ZONE);
  assert.equal(nextWeekday.label, "Tuesday");
  assert.equal(isoDay(nextWeekday), "2026-12-08");

  const inDays = parseWhen("in 3 days", NOON_MONDAY, ZONE);
  assert.equal(inDays.label, "in 3 days");
  assert.equal(isoDay(inDays), "2026-12-10");

  const week = parseWhen("this week", NOON_MONDAY, ZONE);
  assert.equal(isoDay(week), "2026-12-07");
  assert.equal(dayCount(week), 7);

  const weekend = parseWhen("this weekend", NOON_MONDAY, ZONE);
  assert.equal(isoDay(weekend), "2026-12-12");
  assert.equal(dayCount(weekend), 2);
});

test("a written date is read, and a past one rolls to next year", () => {
  const december = parseWhen("12 December", NOON_MONDAY, ZONE);
  assert.equal(december.label, "12 December");
  assert.equal(isoDay(december), "2026-12-12");

  const january = parseWhen("on 1 January", NOON_MONDAY, ZONE);
  assert.equal(isoDay(january), "2027-01-01");

  const numeric = parseWhen("2026-12-24", NOON_MONDAY, ZONE);
  assert.equal(isoDay(numeric), "2026-12-24");

  assert.equal(parseWhen("yesterday", NOON_MONDAY, ZONE), null);
  assert.equal(parseWhen("whenever you like", NOON_MONDAY, ZONE), null);
  // An empty phrase is the plain week, not a failure.
  assert.equal(parseWhen("", NOON_MONDAY, ZONE).label, "in the next seven days");
});

test("only a question about the schedule is read, and changes go to the tools", () => {
  assert.equal(detectCalendarRequest("what's on my calendar today").kind, "agenda");
  assert.equal(detectCalendarRequest("what is on my agenda tomorrow").kind, "agenda");
  assert.equal(detectCalendarRequest("am I free on Friday").kind, "agenda");
  assert.equal(detectCalendarRequest("do I have any meetings this week").kind, "agenda");
  assert.equal(detectCalendarRequest("what is my next appointment").kind, "agenda");

  // A change is not a read: it is proposed by a tool and confirmed by the user.
  assert.equal(detectCalendarRequest("add lunch with Sam to my calendar tomorrow"), null);
  assert.equal(detectCalendarRequest("move my meeting to Thursday"), null);

  for (const input of [
    "read Psalm 23",
    "what does grace mean",
    "find coffee shops in Blantyre",
    "who is the president of Kenya",
    "set a timer for ten minutes",
    "open my email",
    "my meeting went well",
  ]) {
    assert.equal(detectCalendarRequest(input), null, input);
  }
});

test("the chat block quotes the schedule and forbids invention", () => {
  const request = { kind: "agenda", range: parseWhen("today", NOON_MONDAY, ZONE) };
  const block = buildCalendarMessage(request, {
    timeZone: ZONE,
    events: [{ title: "Standup", when: "Mon 7 Dec, 09:00-09:30", allDay: false, location: "Room 2" }],
  });
  assert.match(block, /Standup/);
  assert.match(block, /09:00-09:30/);
  assert.match(block, /Room 2/);
  assert.match(block, /Never invent an event/i);
  assert.match(block, /call calendar_create/);

  assert.match(buildCalendarMessage(request, null), /couldn't reach it/i);
  assert.match(buildCalendarMessage(request, { timeZone: ZONE, events: [] }), /nothing scheduled/i);
  assert.match(buildCalendarSetupMessage(), /GOOGLE_CALENDAR_REFRESH_TOKEN/);
  assert.match(buildCalendarWriteSetupMessage(), /API key cannot write/i);
});

test("the spoken summary is short and names the write tools", () => {
  const request = { range: parseWhen("tomorrow", NOON_MONDAY, ZONE) };
  const summary = summarizeAgendaForTool(request, {
    timeZone: ZONE,
    events: [{ title: "Dentist", when: "Tue 8 Dec, 14:00-15:00", location: "CBD" }],
  });
  assert.match(summary, /Calendar tomorrow: Tue 8 Dec, 14:00-15:00: Dentist at CBD/);
  assert.match(summary, /confirmation/i);
  assert.match(summarizeAgendaForTool(request, { timeZone: ZONE, events: [] }), /Nothing is on the calendar/i);
  assert.match(summarizeAgendaForTool(request, null), /could not be read/i);
});

test("a new event is checked field by field before it can be written", () => {
  assert.deepEqual(validateCreateEvent({ title: "  Dentist ", date: "2026-12-08", start: "14:00", end: "15:00" }), {
    title: "Dentist",
    date: "2026-12-08",
    start: "14:00",
    end: "15:00",
    location: "",
    description: "",
    allDay: false,
  });

  // A start time alone gets one hour, and no times at all is all day.
  assert.equal(validateCreateEvent({ title: "Dentist", date: "2026-12-08", start: "14:00" }).end, "15:00");
  assert.equal(validateCreateEvent({ title: "Holiday", date: "2026-12-08" }).allDay, true);
  assert.equal(validateCreateEvent({ title: "Dentist", date: "2026-12-08", end: "15:00" }), null);

  for (const bad of [
    { title: "D", date: "2026-12-08" },
    { title: "Dentist", date: "2026-13-08" },
    { title: "Dentist", date: "tomorrow" },
    { title: "Dentist", date: "2026-12-08", start: "25:00" },
    { title: "Dentist", date: "2026-12-08", start: "15:00", end: "14:00" },
    { title: "Dentist", date: "2026-12-08", start: "14:00", end: "14:00" },
    null,
  ]) {
    assert.equal(validateCreateEvent(bad), null, JSON.stringify(bad));
  }
  assert.equal(validateCreateEvent({ title: "x".repeat(200), date: "2026-12-08" }), null);
});

test("a deletion names an event and optionally a day", () => {
  assert.deepEqual(validateDeleteEvent({ title: " Dentist " }), { title: "Dentist", date: "" });
  assert.deepEqual(validateDeleteEvent({ title: "Dentist", date: "2026-12-08" }), { title: "Dentist", date: "2026-12-08" });
  assert.equal(validateDeleteEvent({ title: "D" }), null);
  assert.equal(validateDeleteEvent({ title: "Dentist", date: "8 December" }), null);
  assert.equal(validateDeleteEvent(null), null);
});

test("the confirmation wording names the event, the day and the times", () => {
  assert.equal(
    describeCreate({ title: "Dentist", date: "2026-12-08", start: "14:00", end: "15:00", location: "" }),
    'Shall I add "Dentist" on 2026-12-08, 14:00 to 15:00?',
  );
  assert.equal(
    describeCreate({ title: "Holiday", date: "2026-12-08", allDay: true, location: "Zomba" }),
    'Shall I add "Holiday" on 2026-12-08, all day at Zomba?',
  );
  assert.equal(describeDelete({ title: "Dentist", date: "2026-12-08" }), 'Shall I delete "Dentist" on 2026-12-08?');
});

test("a wall-clock time is written in the calendar's zone", () => {
  assert.equal(zonedDateTime("2026-12-08", "14:00", ZONE), "2026-12-08T14:00:00+02:00");
  assert.equal(zonedDateTime("2026-12-08", "14:00", "UTC"), "2026-12-08T14:00:00+00:00");
});

test("credentials decide the mode, and only OAuth can write", () => {
  withoutCalendarConfig(() => {
    assert.equal(readConfig(), null);
    assert.equal(calendar.isCalendarConfigured(), false);
    assert.equal(calendar.canWriteCalendar(), false);
  });

  withEnv({ GOOGLE_CALENDAR_API_KEY: "key", GOOGLE_CALENDAR_ID: undefined }, () => {
    assert.equal(readConfig().mode, "key");
    assert.equal(readConfig().calendarId, "primary");
    assert.equal(calendar.canWriteCalendar(), false);
  });

  withEnv({ GOOGLE_CALENDAR_ID: "team@example.com" }, () => withOauth(() => {
    assert.equal(readConfig().mode, "oauth");
    assert.equal(readConfig().calendarId, "team@example.com");
    assert.equal(calendar.canWriteCalendar(), true);
  }));
});

test("listing, creating and deleting all answer null without credentials", async () => {
  await withoutCalendarConfig(async () => {
    assert.equal(await listEvents(parseWhen("today", NOON_MONDAY, ZONE)), null);
    assert.equal(await createEvent({ title: "Dentist", date: "2026-12-08", start: "14:00", end: "15:00" }), null);
    assert.equal(await deleteEvent("evt_1"), null);
  });
});

test("the create and delete calls carry the documented payload", async () => {
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const target = String(url);
    calls.push({ url: target, method: options.method || "GET", body: options.body });
    if (target === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }), { status: 200 });
    }
    if (options.method === "DELETE") return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ id: "created_1" }), { status: 200 });
  };
  try {
    await withOauth(async () => {
      const created = await createEvent({
        title: "Dentist",
        date: "2026-12-08",
        start: "14:00",
        end: "15:00",
        location: "CBD",
        description: "",
        allDay: false,
      });
      assert.equal(created.id, "created_1");

      const deleted = await deleteEvent("evt_1");
      assert.deepEqual(deleted, { id: "evt_1" });

      // An id with path characters is refused before it reaches the network.
      assert.equal(await deleteEvent("../../evil"), null);
    });
  } finally {
    global.fetch = realFetch;
  }

  const create = calls.find((call) => call.method === "POST" && call.url.includes("/events") && call.body);
  assert.ok(create, "the create call was made");
  assert.equal(create.url.includes("/calendars/primary/events"), true);
  const payload = JSON.parse(create.body);
  assert.equal(payload.summary, "Dentist");
  assert.equal(payload.start.dateTime, "2026-12-08T14:00:00+02:00");
  assert.equal(payload.end.dateTime, "2026-12-08T15:00:00+02:00");
  assert.equal(payload.start.timeZone, ZONE);

  const remove = calls.find((call) => call.method === "DELETE");
  assert.ok(remove.url.endsWith("/events/evt_1"));
});

test("an all-day event ends the day after it starts", async () => {
  const realFetch = global.fetch;
  const bodies = [];
  global.fetch = async (url, options = {}) => {
    if (String(url) === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify({ access_token: "token", expires_in: 3600 }), { status: 200 });
    }
    bodies.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ id: `created_${bodies.length}` }), { status: 200 });
  };
  try {
    await withOauth(async () => {
      const created = await createEvent({
        title: "Holiday", date: "2026-12-08", start: "", end: "", location: "", description: "", allDay: true,
      });
      assert.equal(created.id, "created_1");
      assert.equal(created.when, "2026-12-08 (all day)");

      // A month boundary rolls the end into the next month rather than making one up.
      await createEvent({
        title: "New year", date: "2026-12-31", start: "", end: "", location: "", description: "", allDay: true,
      });
    });
  } finally {
    global.fetch = realFetch;
  }

  // Google reads the all-day end as exclusive, so equal dates would be an empty range.
  assert.deepEqual(bodies[0].start, { date: "2026-12-08" });
  assert.deepEqual(bodies[0].end, { date: "2026-12-09" });
  assert.equal(bodies[0].start.dateTime, undefined);
  assert.deepEqual(bodies[1].start, { date: "2026-12-31" });
  assert.deepEqual(bodies[1].end, { date: "2027-01-01" });

  // The day arithmetic itself, including a leap day.
  assert.equal(calendar.nextDate("2026-12-08"), "2026-12-09");
  assert.equal(calendar.nextDate("2028-02-28"), "2028-02-29");
  assert.equal(calendar.nextDate("2026-02-28"), "2026-03-01");
});

test("the write tools are offered only when the calendar can write", () => {
  const message = "add lunch to my calendar tomorrow at 1pm";
  const capabilities = { apps: [], folders: [], sites: [], controls: [] };

  const calendarTools = (tools) => tools.filter((tool) => tool.name.startsWith("calendar_")).map((tool) => tool.name);

  withoutCalendarConfig(() => {
    assert.deepEqual(calendarTools(selectTools({ message, hasPcCapabilities: false, capabilities })), []);
  });

  withEnv({ GOOGLE_CALENDAR_API_KEY: "key" }, () => {
    assert.deepEqual(calendarTools(selectTools({ message, hasPcCapabilities: false, capabilities })), []);
  });

  withOauth(() => {
    assert.deepEqual(calendarTools(selectTools({ message, hasPcCapabilities: false, capabilities })), ["calendar_create"]);
    assert.deepEqual(
      calendarTools(selectTools({ message: "cancel my dentist appointment", hasPcCapabilities: false, capabilities })),
      ["calendar_delete"],
    );
    // Reading the agenda never offers a write.
    assert.deepEqual(
      calendarTools(selectTools({ message: "what is on my calendar today", hasPcCapabilities: false, capabilities })),
      [],
    );
  });
});

test("the endpoint takes a when phrase, an action, and nothing else it invents", () => {
  assert.equal(calendarRoute.readRequest({ when: "tomorrow" }).label, "tomorrow");
  assert.equal(calendarRoute.readRequest({ range: "next week" }).label, "next week");
  assert.equal(calendarRoute.readRequest({}).label, "in the next seven days");

  assert.equal(calendarRoute.readAction({ action: "create" }), "create");
  assert.equal(calendarRoute.readAction({ action: " DELETE " }), "delete");
  assert.equal(calendarRoute.readAction({}), "list");
  assert.equal(calendarRoute.readAction({ action: "<script>" }), "<script>");
});

test("both new routes finish well inside the function limit vercel.json sets", () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "vercel.json"), "utf8"));
  const functions = config.functions || {};
  const limitMs = (name) => (functions[name] && functions[name].maxDuration) * 1000;

  // Calendar: one token exchange plus one calendar call, each capped at TIMEOUT_MS.
  assert.ok(limitMs("api/calendar.js") >= 2 * calendar.TIMEOUT_MS + 5000);
  // Places: one synchronous actor run, capped at the request's own timeout.
  const places = require("../lib/places.js");
  assert.ok(limitMs("api/places.js") >= places.TIMEOUT_MS + 5000);
  // The actor's own timeout has to be shorter than the request's.
  assert.ok(places.ACTOR_TIMEOUT_SECONDS * 1000 < places.TIMEOUT_MS);
});
