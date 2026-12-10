const $ = (s) => document.querySelector(s);
const orb = $("#orb"), statusEl = $("#status"), log = $("#log"), box = $("#box");
const welcome = $("#welcome"), sendButton = $("#send");
const stateLabel = $("#state-label"), captionEl = $("#caption"), voiceLog = $("#voice-log");
const pendingHost = $("#pending"), textMicButton = $("#text-mic");
const viewButtons = document.querySelectorAll("[data-view]");
const viewVoice = $("#view-voice"), viewText = $("#view-text");
const appShell = $(".app-shell"), accessGate = $("#access-gate"), accessForm = $("#access-form");
const accessInput = $("#access-code"), accessError = $("#access-error");
const userNameInput = $("#user-name"), modeButtons = document.querySelectorAll("[data-mode]");
const orbFaceButtons = document.querySelectorAll("[data-orb-face]");
const orbField = $("#orb-field");
const modeIndicator = $("#mode-indicator"), standbyNotice = $("#standby-notice");
const voiceEngineSelect = $("#voice-engine"), ttsAudio = new Audio();
const voiceEngineStatus = $("#voice-engine-status");
const pcControlEnabledInput = $("#pc-control-enabled"), pcHelperUrlInput = $("#pc-helper-url"), pcHelperTokenInput = $("#pc-helper-token");
const liveToggle = $("#live-voice-enabled"), liveStatusEl = $("#live-voice-status");
// live.js loads first and exposes window.AliceLive. When it is missing or the
// browser cannot run it, every live path below collapses to the old behaviour.
const LIVE_SUPPORTED = Boolean(window.AliceLive && window.AliceLive.supported());
let liveSession = null;
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const LABELS = { idle: "Ready when you are", listening: "Listening… tap the mic to finish", thinking: "SPECTRA is thinking…", speaking: "SPECTRA is speaking. Tap the mic to talk." };
const STATE_LABELS = { idle: "READY", listening: "LISTENING", thinking: "PROCESSING", speaking: "SPEAKING" };

const accessStore = {
  get: () => { try { return sessionStorage.getItem("aliceAccessCode") || ""; } catch { return ""; } },
  set: (value) => { try { sessionStorage.setItem("aliceAccessCode", value); } catch {} },
  remove: () => { try { sessionStorage.removeItem("aliceAccessCode"); } catch {} },
};
// A stable id for this browser. Memory is scoped to (access code, device id);
// there are no accounts, and the id is never derived from the access code.
const deviceStore = {
  get: () => { try { return localStorage.getItem("aliceDeviceId") || ""; } catch { return ""; } },
  set: (value) => { try { localStorage.setItem("aliceDeviceId", value); } catch {} },
};
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function newId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}
let deviceId = deviceStore.get();
if (!DEVICE_ID_PATTERN.test(deviceId)) {
  deviceId = newId();
  deviceStore.set(deviceId);
}

let state = "idle", rec = null, history = [], speakToken = 0, voices = [], activeRequest = null;
let streamInFlight = false, currentView = "voice";
let orbFace = "classic";
let redrawOrb = null;
let accessCode = accessStore.get(), accessCodePromise = null, resolveAccessCode = null;
let pendingItem = null, editingDraft = false, draftCard = null;
let pcCapabilities = null, pcCapabilitiesRequest = 0, pcCapabilitiesUnavailable = false;
let mode = "tap", activeSpeechCancel = null;
let activeAudioUrl = null, audioUnlocked = false;
let orbInputLevel = 0, orbOutputLevel = 0;
let consecutiveFishFailures = 0, fishCooldownUntil = 0;
let voiceNotice = "";
let conversationNoSpeechRetries = 0, conversationRetryTimer = null;
let standbyRestartTimer = null, standbyRestartCount = 0, standbyRestartWindowStarted = 0;
let standbyFailureCount = 0, standbyListeningForCommand = false, awaitingStandbyCommand = false;
let standbyNoticeShown = false;
const CONFIRMATION_PATTERN = /^(?:yes(?:,?\s+(?:please(?:\s+send(?: it)?)?|send(?: it)?|go ahead))?|send(?: it)?|go ahead(?: and send(?: it)?)?|confirm)(?: please)?[.!?]*$/i;
const PC_CONFIRMATION_PATTERN = /^(?:yes(?:,?\s+please)?|confirm|go ahead)(?: please)?[.!?]*$/i;
const CANCELLATION_PATTERN = /^(?:no|cancel|stop|don't|don’t|discard)(?: it| this draft| the draft)?[.!?]*$/i;
const PC_ACTION_TARGET_GROUP = { open_app: "apps", open_folder: "folders", open_site: "sites", close_app: "apps" };
const PC_TEXT_ACTIONS = ["type_text", "clipboard_copy"];
const PC_URL_ACTIONS = ["open_url"];
const PC_TEXT_LIMIT = 500;
const PC_URL_LIMIT = 2048;
// Kept in step with lib/tools.js and pc-agent/server.js.
const PC_ACTIONS = [
  "open_app", "open_folder", "open_site", "open_url", "close_app", "volume_up", "volume_down", "mute",
  "media_play_pause", "media_next", "media_previous", "brightness_up", "brightness_down",
  "microphone_mute", "lock_screen", "switch_window", "close_window", "minimize_all",
  "type_text", "clipboard_copy", "clipboard_paste", "shutdown", "restart",
];
const PC_POWER_ACTIONS = ["shutdown", "restart"];
// Cards and runners, one entry per tool the server can propose.
const CLIENT_TOOLS = {
  draft_email: { label: "Email draft", run: sendPendingDraft },
  pc_action: { label: "Confirm PC action", run: confirmPendingPcAction },
  call_contact: { label: "Confirm call", run: dialPendingContact },
  set_timer: { label: "Timer", run: () => {} },
  calendar_create: { label: "New calendar event", run: confirmPendingCalendarCreate },
  calendar_delete: { label: "Delete calendar event", run: confirmPendingCalendarDelete },
};
const CONVERSATION_END_PATTERN = /^(?:goodbye|that's all|stop listening|thank you,? that's all)\b/i;
const WAKE_WORD_PATTERN = /\b(hey |ok |okay )?spectra\b/i;

function updateControls() {
  sendButton.disabled = state === "thinking" || streamInFlight || !box.value.trim();
  if (draftCard) {
    draftCard.querySelectorAll("button, input, textarea").forEach((control) => {
      // A delete card's button also stays disabled until a real event is matched.
      const needsEvent = control.dataset.requiresEvent === "1";
      control.disabled = state === "thinking" || (needsEvent && !(pendingItem && pendingItem.event));
    });
  }
}

function updateModeUI() {
  const liveOn = liveVoiceEnabled();
  modeButtons.forEach((button) => {
    button.disabled = liveOn;
    button.setAttribute("aria-pressed", String(!liveOn && button.dataset.mode === mode));
  });
  if (liveOn) {
    // A live session is hands-free for its whole life: there is no tap-or-standby
    // choice to make, so the modes are shown as unavailable rather than lied about.
    modeIndicator.hidden = false;
    modeIndicator.textContent = "Live voice: hands-free";
    return;
  }
  const microphoneMayBeOpen = state === "listening" && (mode === "conversation" || mode === "standby");
  modeIndicator.hidden = !microphoneMayBeOpen;
  if (microphoneMayBeOpen) {
    modeIndicator.textContent = mode === "conversation"
      ? "Hands-free on"
      : standbyListeningForCommand
        ? "Standby: listening for your command"
        : "Standby: say “SPECTRA”";
  }
}

function announceStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.className = isError ? "error" : "";
}

function announceVoiceNotice(message) {
  voiceNotice = message;
  announceStatus(message);
}

function setSpokenEngine(engine) {
  if (voiceEngineStatus) voiceEngineStatus.textContent = `Voice: ${engine}`;
}

function shouldUseFishAudio() {
  return voiceEngineSelect.value !== "builtin" && Date.now() >= fishCooldownUntil;
}

function noteFishFailure(error, chunkNumber) {
  const errorCode = error && error.code ? error.code : "voice_unavailable";
  console.debug("[Alice voice fallback]", { errorCode, chunkNumber });
  if (errorCode === "voice_limit") {
    announceVoiceNotice("Fish Audio's daily character limit has been reached. Using the built-in voice.");
  }
  consecutiveFishFailures++;
  if (consecutiveFishFailures >= 3) {
    fishCooldownUntil = Date.now() + 60_000;
    consecutiveFishFailures = 0;
    announceVoiceNotice("Fish Audio is unavailable. I'll try it again in 60 seconds.");
  }
}

function setState(s, msg, isError) {
  state = s;
  orb.dataset.state = s;
  stateLabel.textContent = STATE_LABELS[s] || "READY";
  if (s === "listening") captionEl.textContent = "";
  orb.disabled = s === "thinking";
  orb.setAttribute("aria-label", s === "listening" ? "Stop voice input" : s === "speaking" ? "Interrupt SPECTRA and use voice input" : s === "thinking" ? "SPECTRA is thinking" : "Start voice input");
  statusEl.textContent = msg || LABELS[s];
  statusEl.className = isError ? "error" : "";
  updateControls();
  updateModeUI();
}

function mirrorLine(role, text) {
  const mirror = document.createElement("p");
  mirror.className = role;
  const tag = document.createElement("strong");
  tag.textContent = role === "user" ? "YOU" : "SPECTRA";
  mirror.append(tag, document.createTextNode(text));
  voiceLog.append(mirror);
  while (voiceLog.children.length > 16) voiceLog.firstElementChild.remove();
  voiceLog.scrollTop = voiceLog.scrollHeight;
}

function addLine(role, text, options = {}) {
  welcome.hidden = true;
  const p = document.createElement("p");
  p.className = role; p.textContent = text;
  log.append(p);
  // A live voice turn is kept for the text view only: the voice screen stays
  // voice-only, with no transcript panel and no captions.
  if (options.mirror !== false) mirrorLine(role, text);
  p.scrollIntoView({ block: "end", behavior: "smooth" });
}

function openAccessGate(message) {
  accessError.textContent = message || "";
  accessGate.hidden = false;
  appShell.setAttribute("aria-hidden", "true");
  accessInput.focus();
}

function closeAccessGate() {
  accessGate.hidden = true;
  appShell.removeAttribute("aria-hidden");
}

function requestAccessCode(message) {
  if (accessCodePromise) {
    if (message) accessError.textContent = message;
    return accessCodePromise;
  }
  openAccessGate(message);
  accessCodePromise = new Promise((resolve) => {
    resolveAccessCode = resolve;
  });
  return accessCodePromise;
}

accessForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const enteredCode = accessInput.value.trim();
  if (!enteredCode) {
    accessError.textContent = "Enter your access code to continue.";
    accessInput.focus();
    return;
  }
  accessCode = enteredCode;
  accessStore.set(accessCode);
  accessInput.value = "";
  closeAccessGate();
  if (resolveAccessCode) {
    const resolve = resolveAccessCode;
    resolveAccessCode = null;
    accessCodePromise = null;
    resolve(accessCode);
  }
});

if (accessCode) closeAccessGate();
else openAccessGate("");

async function authenticatedFetch(url, options) {
  let code = accessCode;
  while (true) {
    if (!code) code = await requestAccessCode("Enter your access code to continue.");
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), "x-alice-key": code, "x-alice-device": deviceId },
    });
    if (response.status !== 401) return response;

    const data = await response.json().catch(() => ({}));
    accessCode = "";
    accessStore.remove();
    if (/not configured/i.test(data.error || "")) {
      throw new Error(data.error);
    }
    code = await requestAccessCode(data.error || "Access code was rejected. Enter it again.");
  }
}

function addDraftField(container, label, value, className) {
  const field = document.createElement("div");
  field.className = "draft-field";
  const name = document.createElement("dt");
  name.textContent = label;
  const content = document.createElement("dd");
  content.className = className || "";
  content.textContent = value;
  field.append(name, content);
  container.append(field);
}

// The draft card is fixed to the bottom of the window, so in text mode it has to
// sit above the composer rather than on top of it — otherwise the input SPECTRA asks
// the user to type their changes into is covered.
function positionPending() {
  if (!pendingItem || currentView !== "text") {
    pendingHost.style.bottom = "";
    pendingHost.style.maxHeight = "";
    return;
  }
  const footer = $(".chat-footer");
  const statusbar = $(".statusbar");
  const clearance =
    (footer ? footer.getBoundingClientRect().height : 0) +
    (statusbar ? statusbar.getBoundingClientRect().height : 0) +
    10;
  pendingHost.style.bottom = `${Math.round(clearance)}px`;
  pendingHost.style.maxHeight = `${Math.max(200, Math.round(window.innerHeight - clearance - 24))}px`;
}

window.addEventListener("resize", positionPending);

function removeDraftCard() {
  if (draftCard) draftCard.remove();
  draftCard = null;
  positionPending();
}

function renderDraftCard() {
  removeDraftCard();
  if (!pendingItem) return;

  welcome.hidden = true;
  const card = document.createElement("section");
  card.className = "draft-card";
  const toolName = pendingItem.name;
  const isEmailDraft = toolName === "draft_email";
  const isPcAction = toolName === "pc_action";
  const isCallContact = toolName === "call_contact";
  const isCalendarCreate = toolName === "calendar_create";
  const isCalendarDelete = toolName === "calendar_delete";
  const pendingDraft = isEmailDraft ? pendingItem.args : null;
  const label = (CLIENT_TOOLS[toolName] && CLIENT_TOOLS[toolName].label) || "Action";
  card.setAttribute("aria-label", isPcAction ? "PC action confirmation" : `${label} card`);
  const heading = document.createElement("h2");
  heading.textContent = isEmailDraft && editingDraft ? "Edit email draft" : label;
  card.append(heading);

  if (isEmailDraft && editingDraft) {
    const fields = {};
    for (const [key, label, value, multiline, maxLength] of [
      ["recipient", "To (contact name)", pendingDraft.recipient, false, 120],
      ["subject", "Subject", pendingDraft.subject, false, 150],
      ["body", "Body", pendingDraft.body, true, 3000],
    ]) {
      const wrapper = document.createElement("div");
      wrapper.className = "draft-field";
      const inputLabel = document.createElement("label");
      inputLabel.className = "draft-label";
      inputLabel.textContent = label;
      const input = document.createElement(multiline ? "textarea" : "input");
      input.value = value;
      input.maxLength = maxLength;
      inputLabel.htmlFor = `draft-${key}`;
      input.id = `draft-${key}`;
      wrapper.append(inputLabel, input);
      card.append(wrapper);
      fields[key] = input;
    }

    const actions = document.createElement("div");
    actions.className = "draft-actions";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "primary";
    save.textContent = "Save changes";
    save.addEventListener("click", () => {
      const recipient = fields.recipient.value.trim().replace(/\s+/g, " ");
      const subject = fields.subject.value.replace(/[\r\n]+/g, " ").trim();
      const body = fields.body.value.trim();
      if (!recipient || recipient.length > 120 || recipient.includes("@") || !subject || subject.length > 150 || !body || body.length > 3000) {
        statusEl.textContent = "Check the contact name, subject, and body lengths.";
        statusEl.className = "error";
        return;
      }
      pendingItem = { name: "draft_email", args: { recipient, subject, body } };
      editingDraft = false;
      statusEl.textContent = "Draft updated. It has not been sent.";
      statusEl.className = "";
      renderDraftCard();
    });
    const stopEditing = document.createElement("button");
    stopEditing.type = "button";
    stopEditing.textContent = "Cancel edit";
    stopEditing.addEventListener("click", () => {
      editingDraft = false;
      renderDraftCard();
    });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel draft";
    cancel.addEventListener("click", () => cancelPendingItem(false));
    actions.append(save, stopEditing, cancel);
    card.append(actions);
  } else if (isEmailDraft) {
    const details = document.createElement("div");
    addDraftField(details, "To", pendingDraft.recipient);
    addDraftField(details, "Subject", pendingDraft.subject);
    addDraftField(details, "Body", pendingDraft.body, "draft-body");
    card.append(details);

    const actions = document.createElement("div");
    actions.className = "draft-actions";
    const send = document.createElement("button");
    send.type = "button";
    send.className = "primary";
    send.textContent = "Send email";
    send.addEventListener("click", sendPendingDraft);
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => cancelPendingItem(false));
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Edit";
    edit.addEventListener("click", () => {
      editingDraft = true;
      renderDraftCard();
      $("#draft-recipient").focus();
    });
    actions.append(send, cancel, edit);
    card.append(actions);
  } else if (isPcAction) {
    const pcAction = pendingItem.args;
    const details = document.createElement("div");
    addDraftField(details, "Action", pcAction.action.replace(/_/g, " "));
    if (pcAction.target) addDraftField(details, "Target", pcAction.target);
    if (pcAction.text) addDraftField(details, "Text", pcAction.text, "draft-body");
    if (pcAction.url) addDraftField(details, "URL", pcAction.url, "draft-body");
    if (pendingItem.awaitingPowerConfirmation) {
      const warning = document.createElement("p");
      warning.textContent = pcAction.action === "shutdown"
        ? "This will immediately shut down your PC. Unsaved work may be lost."
        : "This will immediately restart your PC. Unsaved work may be lost.";
      details.append(warning);
    }
    card.append(details);

    const actions = document.createElement("div");
    actions.className = "draft-actions";
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "primary";
    confirm.textContent = pendingItem.awaitingPowerConfirmation
      ? pcAction.action === "shutdown" ? "Shut down now" : "Restart now"
      : "Confirm";
    confirm.addEventListener("click", confirmPendingPcAction);
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => cancelPendingItem(false));
    actions.append(confirm, cancel);
    card.append(actions);
  } else if (isCallContact) {
    const details = document.createElement("div");
    addDraftField(details, "Contact", pendingItem.args.contact);
    if (pendingItem.number) addDraftField(details, "Number", pendingItem.number, "draft-body");
    const note = document.createElement("p");
    note.textContent = pendingItem.error || (pendingItem.number
      ? "Confirming opens your phone with this number ready to dial. SPECTRA is not on the call."
      : "Looking up the number…");
    details.append(note);
    card.append(details);

    const actions = document.createElement("div");
    actions.className = "draft-actions";
    const dial = document.createElement("button");
    dial.type = "button";
    dial.className = "primary";
    dial.textContent = pendingItem.error ? "Try again" : "Call";
    // Nothing is dialled until the number is in hand and the user presses Call.
    dial.disabled = !pendingItem.tel && !pendingItem.error;
    dial.addEventListener("click", () => {
      if (!pendingItem) return;
      if (!pendingItem.tel && pendingItem.error) {
        pendingItem.error = "";
        void resolveContactNumber(pendingItem);
        return;
      }
      dialPendingContact();
    });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => cancelPendingItem(false));
    actions.append(dial, cancel);
    card.append(actions);

    if (!pendingItem.number && !pendingItem.error && !pendingItem.lookingUp) {
      void resolveContactNumber(pendingItem);
    }
  } else if (isCalendarCreate || isCalendarDelete) {
    const details = document.createElement("div");
    if (isCalendarCreate) {
      const event = pendingItem.args;
      addDraftField(details, "Event", event.title);
      addDraftField(details, "When", event.allDay
        ? `${event.date}, all day`
        : `${event.date}, ${event.start} to ${event.end}`);
      if (event.location) addDraftField(details, "Where", event.location);
      const note = document.createElement("p");
      note.textContent = "Nothing is written to your calendar until you press Add event.";
      details.append(note);
    } else {
      const target = pendingItem.event;
      addDraftField(details, "Event", target ? target.title : pendingItem.args.title);
      if (target && target.when) addDraftField(details, "When", target.when);
      if (pendingItem.error) {
        const note = document.createElement("p");
        note.textContent = pendingItem.error;
        details.append(note);
      }
    }
    card.append(details);

    const actions = document.createElement("div");
    actions.className = "draft-actions";
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "primary";
    confirm.textContent = isCalendarCreate ? "Add event" : "Delete event";
    if (isCalendarDelete) confirm.dataset.requiresEvent = "1";
    confirm.disabled = isCalendarDelete && !pendingItem.event;
    confirm.addEventListener("click", () => {
      if (isCalendarCreate) void confirmPendingCalendarCreate();
      else void confirmPendingCalendarDelete();
    });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => cancelPendingItem(false));
    actions.append(confirm, cancel);
    card.append(actions);

    // A deletion acts on a real event id, so the match is looked up before the
    // button can be pressed; the id itself never reaches the model.
    if (isCalendarDelete && !pendingItem.event && !pendingItem.error && !pendingItem.lookingUp) {
      void resolveCalendarTarget(pendingItem);
    }
  } else if (toolName === "set_timer") {
    const details = document.createElement("div");
    const timer = pendingItem.timer;
    const field = document.createElement("div");
    field.className = "draft-field";
    const remaining = document.createElement("dd");
    remaining.className = "draft-body";
    remaining.textContent = formatClock(timer.remaining);
    field.append(remaining);
    details.append(field);
    if (timer.label) addDraftField(details, "For", timer.label);
    card.append(details);

    const actions = document.createElement("div");
    actions.className = "draft-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel timer";
    cancel.addEventListener("click", () => stopTimer());
    actions.append(cancel);
    card.append(actions);
    pendingItem.update = () => { remaining.textContent = formatClock(pendingItem.timer.remaining); };
  }

  pendingHost.append(card);
  draftCard = card;
  updateControls();
  positionPending();
  card.scrollIntoView({ block: "end", behavior: "smooth" });
}

function cancelPendingItem(announce, options = {}) {
  if (!pendingItem) return;
  if (pendingItem.name === "set_timer") stopTimer(false);
  pendingItem = null;
  editingDraft = false;
  removeDraftCard();
  if (announce) addLine("user", announce);
  addLine("alice", "Cancelled.");
  if (options.announce !== false) sayToUser("Cancelled. Nothing was sent or run.");
}

/* ---------- timers ---------- */
// One timer at a time. It lives in the page, so it only runs while SPECTRA is open;
// closing the tab or reloading cancels it, which the spoken confirmation says.
let timerInterval = null, timerAudio = null;

function formatClock(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  const pad = (value) => String(value).padStart(2, "0");
  return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
}

function formatSpokenDuration(seconds) {
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  const parts = [];
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  if (rest || !minutes) parts.push(`${rest} second${rest === 1 ? "" : "s"}`);
  return parts.join(" and ");
}

function playTimerChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    timerAudio = timerAudio || new Ctx();
    for (const [frequency, at] of [[880, 0], [1180, 0.18], [880, 0.36]]) {
      const oscillator = timerAudio.createOscillator();
      const gain = timerAudio.createGain();
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, timerAudio.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.18, timerAudio.currentTime + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, timerAudio.currentTime + at + 0.16);
      oscillator.connect(gain).connect(timerAudio.destination);
      oscillator.start(timerAudio.currentTime + at);
      oscillator.stop(timerAudio.currentTime + at + 0.18);
    }
  } catch {}
}

function stopTimer(announce) {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
  if (announce) {
    const label = pendingItem && pendingItem.timer ? pendingItem.timer.label : "";
    const message = label ? `Stopped the ${label} timer.` : "Timer stopped.";
    addLine("alice", message);
    void speakAndContinue(message);
  }
  pendingItem = null;
  removeDraftCard();
}

function startTimer(args) {
  if (timerInterval) clearInterval(timerInterval);
  const endsAt = Date.now() + args.seconds * 1000;
  pendingItem = { name: "set_timer", args, timer: { remaining: args.seconds, label: args.label, endsAt } };
  timerInterval = setInterval(() => {
    if (!pendingItem || pendingItem.name !== "set_timer") {
      clearInterval(timerInterval);
      timerInterval = null;
      return;
    }
    pendingItem.timer.remaining = Math.max(0, Math.round((endsAt - Date.now()) / 1000));
    if (pendingItem.update) pendingItem.update();
    if (pendingItem.timer.remaining <= 0) finishTimer();
  }, 1000);
  renderDraftCard();
  announceStatus(`Timer running: ${formatClock(args.seconds)} left.`);
}

function finishTimer() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
  const label = pendingItem && pendingItem.timer ? pendingItem.timer.label : "";
  pendingItem = null;
  removeDraftCard();
  playTimerChime();
  const message = label ? `Time's up for ${label}.` : "Time's up.";
  addLine("alice", message);
  announceStatus(message);
  void speakAndContinue(message);
}

/* ---------- speaking ---------- */
// SPECTRA's default voice: the first match in this list that exists on the device.
const PREFERRED = [/google uk english female/i, /aria|jenny|zira/i, /samantha|karen|moira|tessa|serena/i, /female/i];
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};

/* ---------- permanent memory ---------- */
// Two things survive a reload: the recent conversation, and a short list of
// things the user asked SPECTRA to remember. Upstash holds them server-side; when
// it is not configured or not reachable the same two things live in this
// browser instead, so memory never becomes a reason a chat fails.
const TRANSCRIPT_LIMIT = 60;
const FACT_LIMIT = 40;
const memoryList = $("#memory-list"), memoryStatus = $("#memory-status");
const memoryClear = $("#memory-clear"), memoryForm = $("#memory-form"), memoryInput = $("#memory-input");
const memoryNote = $("#memory-note");
const memory = { available: null, shared: false, facts: [] };
let memorySaveTimer = null, memoryLoaded = false, memoryLoadPromise = null;

function readLocalJson(key) {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function writeLocalJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function pushHistory(...entries) {
  for (const entry of entries) {
    if (entry && (entry.role === "user" || entry.role === "assistant") && typeof entry.content === "string" && entry.content) {
      history.push({ role: entry.role, content: entry.content });
    }
  }
  if (history.length > TRANSCRIPT_LIMIT) history = history.slice(-TRANSCRIPT_LIMIT);
  scheduleTranscriptSave();
}

function scheduleTranscriptSave() {
  clearTimeout(memorySaveTimer);
  memorySaveTimer = setTimeout(() => { void persistTranscript(); }, 900);
}

async function persistTranscript() {
  const entries = history.slice(-TRANSCRIPT_LIMIT).map((entry) => ({ role: entry.role, content: entry.content, at: Date.now() }));
  if (memory.available === false) {
    writeLocalJson("aliceTranscriptLocal", entries);
    return;
  }
  try {
    const res = await authenticatedFetch("/api/memory", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: entries }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.available === false) {
      memory.available = false;
      writeLocalJson("aliceTranscriptLocal", entries);
      renderMemoryPanel();
      return;
    }
    if (!res.ok) throw new Error("save failed");
  } catch {
    writeLocalJson("aliceTranscriptLocal", entries);
  }
}

function clearHistory() {
  history = [];
  clearTimeout(memorySaveTimer);
  void persistTranscript();
}

function hydrateTranscript(entries) {
  if (history.length) return;
  const restored = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && (entry.role === "user" || entry.role === "assistant") && typeof entry.content === "string" && entry.content)
    .slice(-TRANSCRIPT_LIMIT)
    .map((entry) => ({ role: entry.role, content: entry.content }));
  if (!restored.length) return;
  history = restored;
  log.replaceChildren();
  voiceLog.replaceChildren();
  welcome.hidden = true;
  for (const entry of restored) {
    const line = document.createElement("p");
    line.className = entry.role;
    line.textContent = entry.content;
    log.append(line);
    mirrorLine(entry.role, entry.content);
  }
  log.lastElementChild?.scrollIntoView({ block: "end" });
}

function loadMemory() {
  if (memoryLoaded) return Promise.resolve();
  if (memoryLoadPromise) return memoryLoadPromise;
  memoryLoadPromise = (async () => {
    try {
      const res = await authenticatedFetch("/api/memory", { method: "GET" });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.available === true) {
        memory.available = true;
        memory.shared = data.shared === true;
        memory.facts = Array.isArray(data.facts) ? data.facts : [];
        hydrateTranscript(data.transcript);
      } else {
        memory.available = res.ok && data.available === false ? false : null;
        memory.shared = false;
        memory.facts = readLocalJson("aliceFactsLocal");
        hydrateTranscript(readLocalJson("aliceTranscriptLocal"));
      }
    } catch {
      memory.available = null;
      memory.facts = readLocalJson("aliceFactsLocal");
      hydrateTranscript(readLocalJson("aliceTranscriptLocal"));
    }
    memoryLoaded = true;
    renderMemoryPanel();
  })();
  return memoryLoadPromise;
}

function sanitizeMemoryText(value) {
  if (typeof value !== "string") return "";
  const text = value.normalize("NFC").replace(/\s+/g, " ").trim().replace(/^that\s+/i, "");
  if (text.length < 3 || /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(text) ||
      /\b(?:https?:\/\/|www\.)\S+/i.test(text)) return "";
  return [...text].slice(0, 240).join("").trim();
}

function recallSummary() {
  const texts = memory.facts.map((fact) => fact.text).filter(Boolean);
  if (!texts.length) return "I haven't been asked to remember anything yet.";
  if (texts.length === 1) return `I remember this: ${texts[0]}.`;
  const shown = texts.slice(0, 4);
  const rest = texts.length - shown.length;
  return `I remember: ${shown.join("; ")}${rest > 0 ? `, and ${rest} more you can see in Settings` : ""}.`;
}

async function rememberFact(text) {
  const clean = sanitizeMemoryText(text);
  if (!clean) throw new Error("Please give me a short fact without an email address or link.");
  if (memory.available === false) {
    memory.facts = [...memory.facts, { id: newId(), text: clean, createdAt: Date.now() }].slice(-FACT_LIMIT);
    writeLocalJson("aliceFactsLocal", memory.facts);
    renderMemoryPanel();
    return;
  }
  const res = await authenticatedFetch("/api/memory", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: clean }),
  });
  const data = await res.json().catch(() => ({}));
  if (data.available === false) {
    memory.available = false;
    return rememberFact(clean);
  }
  if (!res.ok || !Array.isArray(data.facts)) throw new Error(data.error || "I couldn't save that just now.");
  memory.facts = data.facts;
  renderMemoryPanel();
}

async function forgetFact(id) {
  if (memory.available === false) {
    memory.facts = memory.facts.filter((fact) => fact.id !== id);
    writeLocalJson("aliceFactsLocal", memory.facts);
    renderMemoryPanel();
    return;
  }
  const res = await authenticatedFetch(`/api/memory?id=${encodeURIComponent(id)}`, { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (data.available === false) {
    memory.available = false;
    return forgetFact(id);
  }
  if (!res.ok || !Array.isArray(data.facts)) throw new Error(data.error || "I couldn't forget that just now.");
  memory.facts = data.facts;
  renderMemoryPanel();
}

async function forgetAllFacts() {
  if (memory.available === false) {
    memory.facts = [];
    writeLocalJson("aliceFactsLocal", []);
    renderMemoryPanel();
    return;
  }
  const res = await authenticatedFetch("/api/memory?all=1", { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (data.available === false) {
    memory.available = false;
    return forgetAllFacts();
  }
  if (!res.ok || !Array.isArray(data.facts)) throw new Error(data.error || "I couldn't clear my notes just now.");
  memory.facts = data.facts;
  renderMemoryPanel();
}

function renderMemoryPanel() {
  if (!memoryList || !memoryStatus) return;
  memoryStatus.textContent = memory.available === true
    ? memory.shared
      ? "Saved on the server for all your devices."
      : "Saved on the server for this browser."
    : memory.available === false
      ? "Saved in this browser only."
      : "Connecting…";
  memoryStatus.classList.toggle("local-only", memory.available === false);
  if (memoryNote) {
    memoryNote.textContent = memory.shared
      ? "Shared by every device that uses your access code, so Forget everything clears them all. Starting a new conversation clears the chat, not these notes."
      : "Tied to this browser. Starting a new conversation clears the chat, not these notes.";
  }
  memoryList.replaceChildren();

  if (!memory.facts.length) {
    const empty = document.createElement("li");
    empty.className = "memory-empty";
    empty.textContent = "Nothing remembered yet. Say “remember that…” or add one above.";
    memoryList.append(empty);
  } else {
    for (const fact of memory.facts) {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = fact.text;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "memory-forget";
      remove.dataset.forgetId = fact.id;
      remove.textContent = "Forget";
      item.append(label, remove);
      memoryList.append(item);
    }
  }
  if (memoryClear) memoryClear.disabled = !memory.facts.length;
}

if (memoryList) {
  memoryList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-forget-id]");
    if (!button) return;
    button.disabled = true;
    void forgetFact(button.dataset.forgetId).catch(() => announceStatus("Couldn't forget that just now.", true));
  });
}
if (memoryClear) {
  memoryClear.addEventListener("click", () => {
    void forgetAllFacts()
      .then(() => announceStatus(memory.shared ? "Memory cleared on every device." : "Memory cleared."))
      .catch(() => announceStatus("Couldn't clear memory just now.", true));
  });
}
if (memoryForm) {
  memoryForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = memoryInput.value.trim();
    if (!text) return;
    memoryInput.value = "";
    void rememberFact(text)
      .then(() => announceStatus("Noted."))
      .catch(() => {
        if (!memoryInput.value) memoryInput.value = text;
        announceStatus("Couldn't save that just now.", true);
      });
  });
}

const REMEMBER_PATTERN = /^(?:please\s+)?remember(?:\s+that)?\s+(.+?)[.!]?$/i;
const FORGET_ONE_PATTERN = /^(?:please\s+)?forget(?:\s+that)?\s+(.+?)[.!]?$/i;
const FORGET_ALL_PATTERN = /^(?:please\s+)?forget everything(?: about me)?[.!]?$/i;
const RECALL_PATTERN = /^(?:what do you (?:remember|know about me)|what have you remembered)\??$/i;

function runMemoryReply(text, work) {
  addLine("user", text);
  pushHistory({ role: "user", content: text });
  setState("thinking", "Making a note…");
  Promise.resolve()
    .then(work)
    .then((reply) => {
      addLine("alice", reply);
      pushHistory({ role: "assistant", content: reply });
      setState("idle");
      void speakAndContinue(reply);
    })
    .catch((error) => {
      const reply = error.message || "I couldn't update my notes just now.";
      addLine("alice", reply);
      pushHistory({ role: "assistant", content: reply });
      setState("idle", reply, true);
      void speakAndContinue(reply);
    });
}

function handleMemoryCommand(text) {
  if (RECALL_PATTERN.test(text)) {
    addLine("user", text);
    const reply = recallSummary();
    addLine("alice", reply);
    pushHistory({ role: "user", content: text }, { role: "assistant", content: reply });
    void speakAndContinue(reply);
    return true;
  }
  if (FORGET_ALL_PATTERN.test(text)) {
    runMemoryReply(text, async () => {
      await forgetAllFacts();
      return "Done. I've cleared my notes.";
    });
    return true;
  }
  const forget = text.match(FORGET_ONE_PATTERN);
  if (forget) {
    const phrase = forget[1].trim().toLowerCase();
    runMemoryReply(text, async () => {
      const match = memory.facts.find((fact) => fact.text.toLowerCase().includes(phrase));
      if (!match) return "I don't have a note about that.";
      await forgetFact(match.id);
      return "I've forgotten that.";
    });
    return true;
  }
  const remember = text.match(REMEMBER_PATTERN);
  if (remember) {
    const fact = remember[1].trim();
    runMemoryReply(text, async () => {
      await rememberFact(fact);
      return "Noted.";
    });
    return true;
  }
  return false;
}

void loadMemory();

/* ---------- reminders ---------- */
// A reminder is kept on the server, so it survives a closed tab and reaches your
// phone. While the app is open it is also shown here; the daily cron emails the
// rest. Hobby can only run that cron once a day, which is why the app asks.
const remindersList = $("#reminders-list"), remindersStatus = $("#reminders-status");
const reminderForm = $("#reminder-form"), reminderInput = $("#reminder-input"), reminderWhen = $("#reminder-when");
const reminders = { available: null, items: [] };
const REMINDER_POLL_MS = 60000;

function formatReminderTime(dueAt) {
  const date = new Date(dueAt);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function renderReminders() {
  if (!remindersList || !remindersStatus) return;
  remindersStatus.textContent = reminders.available === true
    ? "Saved on the server."
    : reminders.available === false
      ? "Reminders need the memory store."
      : "Connecting…";
  remindersStatus.classList.toggle("local-only", reminders.available === false);
  remindersList.replaceChildren();

  if (!reminders.items.length) {
    const empty = document.createElement("li");
    empty.className = "memory-empty";
    empty.textContent = "No reminders set.";
    remindersList.append(empty);
    return;
  }

  for (const reminder of reminders.items) {
    const item = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = reminder.text;
    const when = document.createElement("span");
    when.className = "reminder-when";
    when.textContent = formatReminderTime(reminder.dueAt);
    label.append(when);
    if (reminder.dueAt <= Date.now()) item.classList.add("reminder-due");

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "memory-forget";
    remove.dataset.reminderId = reminder.id;
    remove.textContent = "Remove";
    item.append(label, remove);
    remindersList.append(item);
  }
}

async function loadReminders() {
  try {
    const res = await authenticatedFetch("/api/brief", { method: "GET" });
    const data = await res.json().catch(() => ({}));
    if (data.available === false) {
      reminders.available = false;
      reminders.items = [];
    } else if (res.ok) {
      reminders.available = true;
      reminders.items = Array.isArray(data.reminders) ? data.reminders : [];
    }
  } catch {
    reminders.available = null;
  }
  renderReminders();
}

function askNotificationPermission() {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "default") void Notification.requestPermission();
  } catch {}
}

function showReminderNotification(reminder) {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    new Notification("SPECTRA reminder", { body: reminder.text, tag: reminder.id });
  } catch {}
}

// "text" is the whole phrase; the server reads the time out of it. A number for
// dueAt skips that and is used by the Settings form.
async function createReminder(text, dueAt) {
  const body = Number.isFinite(dueAt) ? { text, dueAt } : { text };
  const res = await authenticatedFetch("/api/brief", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.reminder) throw new Error(data.error || "I couldn't set that reminder.");
  reminders.available = true;
  if (Array.isArray(data.reminders)) reminders.items = data.reminders;
  renderReminders();
  return data.reminder;
}

async function removeReminder(id) {
  const res = await authenticatedFetch(`/api/brief?id=${encodeURIComponent(id)}`, { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "I couldn't remove that reminder.");
  if (Array.isArray(data.reminders)) reminders.items = data.reminders;
  renderReminders();
}

// Claims what is due. The server removes each one as it is handed over, so a
// reminder is shown or emailed once, never twice.
async function checkDueReminders() {
  try {
    const res = await authenticatedFetch("/api/brief?action=due", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    const due = Array.isArray(data.due) ? data.due : [];
    if (!due.length) return;
    for (const reminder of due) {
      const line = `Reminder: ${reminder.text}`;
      addLine("alice", line);
      pushHistory({ role: "assistant", content: line });
      announceStatus(line);
      showReminderNotification(reminder);
    }
    await loadReminders();
  } catch {
    // A reminder that cannot be checked now is still in the store for later.
  }
}

const REMIND_PATTERN = /^remind\s+me\b/i;

function handleReminderCommand(text) {
  if (!REMIND_PATTERN.test(text)) return false;
  addLine("user", text);
  pushHistory({ role: "user", content: text });
  setState("thinking", "Setting the reminder…");
  createReminder(text)
    .then((reminder) => {
      const reply = `I'll remind you ${formatReminderTime(reminder.dueAt)}: ${reminder.text}.`;
      addLine("alice", reply);
      pushHistory({ role: "assistant", content: reply });
      setState("idle");
      askNotificationPermission();
      void speakAndContinue(reply);
    })
    .catch((error) => {
      const reply = error.message || "I couldn't set that reminder.";
      addLine("alice", reply);
      pushHistory({ role: "assistant", content: reply });
      setState("idle", reply, true);
      void speakAndContinue(reply);
    });
  return true;
}

if (remindersList) {
  remindersList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-reminder-id]");
    if (!button) return;
    button.disabled = true;
    void removeReminder(button.dataset.reminderId).catch((error) => announceStatus(error.message, true));
  });
}

if (reminderForm) {
  reminderForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = reminderInput.value.trim();
    const when = reminderWhen.value ? new Date(reminderWhen.value).getTime() : NaN;
    if (!text || !Number.isFinite(when)) {
      announceStatus("Add what to remind you about and a time.", true);
      return;
    }
    void createReminder(text, when)
      .then(() => {
        reminderInput.value = "";
        reminderWhen.value = "";
        announceStatus("Reminder set.");
        askNotificationPermission();
      })
      .catch((error) => announceStatus(error.message, true));
  });
}

void loadReminders().then(checkDueReminders);
setInterval(() => {
  if (document.visibilityState === "visible") void checkDueReminders();
}, REMINDER_POLL_MS);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void checkDueReminders();
});

/* ---------- voice / text views ---------- */
function setView(nextView, options = {}) {
  currentView = nextView === "text" ? "text" : "voice";
  viewVoice.hidden = currentView !== "voice";
  viewText.hidden = currentView !== "text";
  viewButtons.forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.view === currentView));
  });
  store.set("aliceViewMode", currentView);
  // A live session follows you into text mode: typing there joins the same
  // conversation, so switching views must not tear the session down.
  positionPending();
  if (!options.silent) announceStatus(currentView === "text" ? "Text mode." : "Voice mode.");
  if (currentView === "text") {
    log.scrollTop = log.scrollHeight;
    if (options.focus) box.focus({ preventScroll: true });
  } else if (options.focus) {
    orb.focus({ preventScroll: true });
  }
}

function setOrbFace(nextFace) {
  orbFace = nextFace === "fluid" ? "fluid" : "classic";
  orbField.dataset.face = orbFace;
  orbFaceButtons.forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.orbFace === orbFace));
  });
  store.set("aliceOrbFace", orbFace);
  if (redrawOrb) redrawOrb();
}

orbFace = store.get("aliceOrbFace") === "fluid" ? "fluid" : "classic";
setOrbFace(orbFace);
orbFaceButtons.forEach((button) => {
  button.addEventListener("click", () => setOrbFace(button.dataset.orbFace));
});

viewButtons.forEach((button) => {
  button.addEventListener("click", () => {
    unlockAudio();
    setView(button.dataset.view, { focus: true });
  });
});

textMicButton.addEventListener("click", () => {
  unlockAudio();
  if (liveVoiceEnabled()) {
    if (liveVoiceActive()) stopLiveVoice("Live voice off.");
    else void startLiveVoice();
    return;
  }
  if (state === "thinking" || streamInFlight) return;
  setView("voice", { focus: true });
  if (state !== "listening") startTapListening();
});

setView(store.get("aliceViewMode") === "text" ? "text" : "voice", { silent: true });
if (LIVE_SUPPORTED && liveToggle) {
  // On by default, because a live session is the whole point of this voice mode;
  // one tap in Settings puts the built-in tap voice back.
  liveToggle.checked = store.get("aliceLiveVoice") !== "false";
}

const savedPcControlEnabled = store.get("alicePcControlEnabled") === "true";
pcControlEnabledInput.checked = savedPcControlEnabled;
pcHelperUrlInput.value = store.get("alicePcHelperUrl") || "http://127.0.0.1:8765";
pcHelperTokenInput.value = store.get("alicePcHelperToken") || "";
pcControlEnabledInput.addEventListener("change", () => {
  store.set("alicePcControlEnabled", String(pcControlEnabledInput.checked));
  void refreshPcCapabilities();
});
pcHelperUrlInput.addEventListener("change", () => {
  store.set("alicePcHelperUrl", pcHelperUrlInput.value);
  void refreshPcCapabilities();
});
pcHelperTokenInput.addEventListener("change", () => {
  store.set("alicePcHelperToken", pcHelperTokenInput.value);
  void refreshPcCapabilities();
});

function getPcHelperUrl() {
  const url = new URL(pcHelperUrlInput.value.trim());
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("The PC helper URL must point to localhost.");
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

function sanitizePcCapabilities(value) {
  const validKey = /^[a-z0-9 _-]{1,30}$/i;
  const cleanList = (list) => Array.isArray(list)
    ? [...new Set(list.filter((key) => typeof key === "string" && validKey.test(key)))].slice(0, 30)
    : [];
  return {
    apps: cleanList(value && value.apps),
    folders: cleanList(value && value.folders),
    sites: cleanList(value && value.sites),
    controls: cleanList(value && value.controls),
  };
}

function validatePcAction(value) {
  if (!pcCapabilities || !value || !PC_ACTIONS.includes(value.action)) return null;
  if (PC_URL_ACTIONS.includes(value.action)) {
    if (!pcCapabilities.controls.includes(value.action)) return null;
    const url = normalizePcActionUrl(value.url);
    if (!url || (value.target != null && value.target !== "") ||
        (value.text != null && value.text !== "")) return null;
    return { action: value.action, target: null, text: null, url };
  }
  if (value.url != null && value.url !== "") return null;
  const group = PC_ACTION_TARGET_GROUP[value.action];
  if (group) {
    if (typeof value.target !== "string" || !pcCapabilities[group].includes(value.target)) return null;
    return { action: value.action, target: value.target, text: null, url: null };
  }
  if (!pcCapabilities.controls.includes(value.action)) return null;
  if (PC_TEXT_ACTIONS.includes(value.action)) {
    if (typeof value.text !== "string") return null;
    const text = value.text.replace(/\r\n?/g, "\n").trim();
    if (!text || text.length > PC_TEXT_LIMIT) return null;
    return { action: value.action, target: null, text, url: null };
  }
  return { action: value.action, target: null, text: null, url: null };
}

function normalizePcActionUrl(value) {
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
  if ((url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname || url.username || url.password) return null;
  return url.href;
}

async function refreshPcCapabilities() {
  const requestId = ++pcCapabilitiesRequest;
  pcCapabilities = null;
  pcCapabilitiesUnavailable = false;
  if (!pcControlEnabledInput.checked) return;

  try {
    const helperUrl = getPcHelperUrl();
    const pairingToken = pcHelperTokenInput.value.trim();
    if (!pairingToken) throw new Error("Pairing token is missing.");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    let response;
    try {
      response = await fetch(`${helperUrl}/capabilities`, {
        headers: { Authorization: `Bearer ${pairingToken}` },
        redirect: "error",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) throw new Error("PC helper did not accept the request.");
    const result = await response.json();
    if (requestId !== pcCapabilitiesRequest) return;
    pcCapabilities = sanitizePcCapabilities(result);
    pcCapabilitiesUnavailable = false;
    announceStatus("PC helper connected.");
  } catch {
    if (requestId !== pcCapabilitiesRequest) return;
    pcCapabilities = null;
    pcCapabilitiesUnavailable = true;
    announceStatus("Can't reach the PC helper. Is it running?", true);
  }
}

void refreshPcCapabilities();

const savedUserName = store.get("aliceUserName");
userNameInput.value = savedUserName === null ? "sir" : savedUserName;
userNameInput.addEventListener("input", () => store.set("aliceUserName", userNameInput.value));
const savedVoiceEngine = store.get("aliceVoiceEngine");
voiceEngineSelect.value = savedVoiceEngine === "builtin" ? "builtin" : "auto";
voiceEngineSelect.addEventListener("change", () => {
  store.set("aliceVoiceEngine", voiceEngineSelect.value);
  voiceNotice = "";
  announceStatus(voiceEngineSelect.value === "builtin" ? "Using the built-in voice." : "Fish Audio voice enabled with built-in fallback.");
});
$("#clear-user-name").addEventListener("click", () => {
  userNameInput.value = "";
  store.set("aliceUserName", "");
  announceStatus("Name preference cleared.");
});

function getUserName() {
  return userNameInput.value;
}

function loadVoices() {
  voices = speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
  const sel = $("#voice");
  if (!sel) return;
  sel.innerHTML = "";
  sel.append(new Option("SPECTRA’s default", ""));
  voices.forEach((v) => sel.append(new Option(`${v.name} (${v.lang})`, v.name)));
  const saved = store.get("aliceVoice");
  sel.value = voices.some((v) => v.name === saved) ? saved : "";
}
if ("speechSynthesis" in window) { loadVoices(); speechSynthesis.onvoiceschanged = loadVoices; }

function pickVoice() {
  const chosen = voices.find((v) => v.name === store.get("aliceVoice"));
  if (chosen) return chosen;
  for (const re of PREFERRED) {
    const v = voices.find((x) => re.test(x.name));
    if (v) return v;
  }
  return voices[0] || null;
}

function makeSentenceChunks(text) {
  const clean = text.replace(/\[(.*?)\]\(.*?\)/g, "$1").replace(/[*_`#>]/g, "").trim();
  const sentences = clean.match(/[^.!?…\n]+[.!?…]*["')}\]]*|\n+/g) || (clean ? [clean] : []);
  const chunks = [];
  let group = "";
  const pushGroup = () => {
    if (group) chunks.push(group);
    group = "";
  };
  const splitOversizedSentence = (sentence) => {
    let remaining = sentence.trim();
    while (remaining.length > 600) {
      let splitAt = remaining.lastIndexOf(" ", 600);
      if (splitAt < 1) splitAt = 600;
      chunks.push(remaining.slice(0, splitAt).trim());
      remaining = remaining.slice(splitAt).trimStart();
    }
    if (remaining) chunks.push(remaining);
  };

  for (const sentence of sentences) {
    const trimmed = sentence.trim();
    if (!trimmed) continue;
    if (trimmed.length > 600) {
      pushGroup();
      splitOversizedSentence(trimmed);
      continue;
    }
    if (group && group.length + trimmed.length + 1 > 250) pushGroup();
    if (trimmed.length > 250) {
      chunks.push(trimmed);
      continue;
    }
    group = group ? `${group} ${trimmed}` : trimmed;
  }
  pushGroup();
  return chunks;
}

function unlockAudio() {
  if (audioUnlocked) return;

  const sampleRate = 8000, sampleCount = 800;
  const wave = new ArrayBuffer(44 + sampleCount);
  const view = new DataView(wave);
  const writeText = (offset, value) => {
    for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + sampleCount, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  writeText(36, "data");
  view.setUint32(40, sampleCount, true);

  const silentUrl = URL.createObjectURL(new Blob([wave], { type: "audio/wav" }));
  ttsAudio.muted = true;
  ttsAudio.src = silentUrl;
  ttsAudio.onplaying = () => {
    audioUnlocked = true;
    ttsAudio.pause();
    ttsAudio.onplaying = null;
    ttsAudio.onended = null;
    ttsAudio.onerror = null;
    ttsAudio.removeAttribute("src");
    ttsAudio.load();
    ttsAudio.muted = false;
    URL.revokeObjectURL(silentUrl);
  };
  const playResult = ttsAudio.play();
  if (playResult && typeof playResult.catch === "function") {
    playResult.catch(() => {
      ttsAudio.muted = false;
      ttsAudio.onplaying = null;
      ttsAudio.removeAttribute("src");
      ttsAudio.load();
      URL.revokeObjectURL(silentUrl);
    });
  }
}

function releaseAudioSource() {
  ttsAudio.pause();
  ttsAudio.onplaying = null;
  ttsAudio.onended = null;
  ttsAudio.onerror = null;
  if (activeAudioUrl) {
    URL.revokeObjectURL(activeAudioUrl);
    activeAudioUrl = null;
  }
  ttsAudio.removeAttribute("src");
  ttsAudio.load();
}

function playFishAudio(blob) {
  return new Promise((resolve, reject) => {
    releaseAudioSource();
    const url = URL.createObjectURL(blob);
    activeAudioUrl = url;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      ttsAudio.onplaying = null;
      ttsAudio.onended = null;
      ttsAudio.onerror = null;
      if (activeAudioUrl === url) {
        URL.revokeObjectURL(url);
        activeAudioUrl = null;
      }
      if (error) reject(error);
      else resolve();
    };
    ttsAudio.onplaying = () => setSpokenEngine("Fish Audio");
    ttsAudio.onended = () => finish();
    ttsAudio.onerror = () => {
      const error = new Error("Audio playback failed.");
      error.code = "voice_playback_failed";
      finish(error);
    };
    ttsAudio.src = url;
    const playResult = ttsAudio.play();
    if (playResult && typeof playResult.catch === "function") {
      playResult.catch((error) => finish(error));
    }
  });
}

function speakBuiltIn(chunks, token) {
  const voice = pickVoice();
  return chunks.reduce((sequence, chunk) => sequence.then(() => {
    if (token !== speakToken || !("speechSynthesis" in window)) return;
    return new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(chunk);
      if (voice) { utterance.voice = voice; utterance.lang = voice.lang; }
      utterance.onstart = () => setSpokenEngine("Built-in");
      utterance.onend = resolve;
      utterance.onerror = resolve;
      speechSynthesis.speak(utterance);
    });
  }), Promise.resolve());
}

async function fetchFishAudioWithRetry(text, controllers, shouldCancel) {
  const backoffMs = [500, 1500];
  for (let attempt = 0; ; attempt++) {
    if (shouldCancel()) {
      const error = new Error("Speech cancelled.");
      error.code = "voice_cancelled";
      throw error;
    }

    const controller = new AbortController();
    controllers.add(controller);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 15000);
    try {
      const response = await authenticatedFetch("/api/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const knownCodes = ["voice_limit", "voice_rate_limited", "voice_timeout", "voice_unavailable"];
        const error = new Error("Fish Audio voice unavailable.");
        error.code = knownCodes.includes(data.error)
          ? data.error
          : response.status === 429
            ? "voice_rate_limited"
            : response.status === 504 ? "voice_timeout" : "voice_unavailable";
        error.status = response.status;
        throw error;
      }
      return await response.blob();
    } catch (caught) {
      let error = caught instanceof Error ? caught : new Error("Fish Audio voice unavailable.");
      if (timedOut || (error && error.name === "AbortError" && !shouldCancel())) {
        error = new Error("Fish Audio request timed out.");
        error.code = "voice_timeout";
        error.status = 504;
      } else if (!error.code) {
        error.code = shouldCancel() ? "voice_cancelled" : "voice_unavailable";
      }
      const retryable = error.code === "voice_rate_limited" ||
        error.code === "voice_timeout" ||
        (error.status >= 500 && error.status <= 599);
      if (!retryable || attempt >= backoffMs.length || shouldCancel()) throw error;
      await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]));
    } finally {
      clearTimeout(timeout);
      controllers.delete(controller);
    }
  }
}

function speak(text, timing = null) {
  // A live session speaks with Gemini's own voice; browser speech would talk
  // over it, so announcements go through the session instead.
  if (liveVoiceActive()) return Promise.resolve();
  if (streamSpeech) teardownStreamSpeech();
  const previousCancel = activeSpeechCancel;
  activeSpeechCancel = null;
  if (previousCancel) previousCancel();
  voiceNotice = "";
  const token = ++speakToken;
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  releaseAudioSource();

  const chunks = makeSentenceChunks(text);
  if (!chunks.length) {
    if (state === "speaking") setState("idle");
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let fishEnabled = shouldUseFishAudio();
    let fishFailed = false;
    const controllers = new Set();
    const pending = new Map();
    const finish = () => {
      if (settled) return;
      settled = true;
      if (activeSpeechCancel === cancel) activeSpeechCancel = null;
      if (token === speakToken && state === "speaking") setState("idle", voiceNotice || undefined);
      resolve();
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      if (token === speakToken) speakToken++;
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
      if ("speechSynthesis" in window) speechSynthesis.cancel();
      releaseAudioSource();
      if (activeSpeechCancel === cancel) activeSpeechCancel = null;
      if (state === "speaking") setState("idle");
      resolve();
    };
    const fetchChunk = (index) => {
      if (pending.has(index)) return pending.get(index);
      const request = fetchFishAudioWithRetry(
        chunks[index],
        controllers,
        () => token !== speakToken || fishFailed,
      );
      request.catch(() => {});
      pending.set(index, request);
      return request;
    };
    const fallback = async (startIndex) => {
      if (token !== speakToken) return;
      await speakBuiltIn(chunks.slice(startIndex), token);
    };

    activeSpeechCancel = cancel;
    setState("speaking");
    void (async () => {
      if (!fishEnabled) {
        await speakBuiltIn(chunks, token);
        finish();
        return;
      }

      let request = fetchChunk(0);
      for (let index = 0; index < chunks.length; index++) {
        if (token !== speakToken) return;
        try {
          const audio = await request;
          if (token !== speakToken) return;
          const nextRequest = index + 1 < chunks.length ? fetchChunk(index + 1) : null;
          if (index === 0 && timing) {
            console.info("[Alice timing]", {
              event: "speech-start",
              timeToSpeechStartMs: Math.round(performance.now() - timing.requestStartedAt),
              speechQueueDelayMs: Math.round(performance.now() - timing.responseReadyAt),
            });
          }
          try {
            await playFishAudio(audio);
            consecutiveFishFailures = 0;
          } catch (error) {
            if (token !== speakToken) return;
            noteFishFailure(error, index + 1);
            fishFailed = true;
            fishEnabled = false;
            controllers.forEach((controller) => controller.abort());
            await fallback(index);
            finish();
            return;
          }
          request = nextRequest;
        } catch (error) {
          if (token !== speakToken) return;
          noteFishFailure(error, index + 1);
          fishFailed = true;
          fishEnabled = false;
          controllers.forEach((controller) => controller.abort());
          await fallback(index);
          finish();
          return;
        }
      }
      finish();
    })().catch((error) => {
      if (token === speakToken) {
        if (fishEnabled) noteFishFailure(error, 1);
        void speakBuiltIn(chunks, token).finally(finish);
      }
    });
  });
}

function stopSpeaking() {
  if (liveVoiceActive()) {
    liveSession.interrupt();
    return;
  }
  const wasStreaming = Boolean(streamSpeech);
  if (wasStreaming) teardownStreamSpeech();
  if (activeSpeechCancel) activeSpeechCancel();
  else {
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    releaseAudioSource();
  }
  if (wasStreaming && state === "speaking") setState("idle");
}

function resumeListeningAfterSpeech() {
  if (liveVoiceActive()) return;
  if (state === "thinking" || state === "speaking") return;
  if (mode === "conversation") startConversationListening();
  else if (mode === "standby") {
    if (awaitingStandbyCommand) startStandbyCommandListening();
    else startStandbyListening();
  }
}

async function speakAndContinue(text, timing = null) {
  if (rec) stopListening();
  await speak(text, timing);
  resumeListeningAfterSpeech();
}

/* ---------- streaming speech ---------- */
// Streaming replies are spoken sentence by sentence, so SPECTRA starts talking
// while the rest of the answer is still arriving.
let streamSpeech = null;

function takeSpeechChunks(buffer) {
  const chunks = [];
  const sentences = [];
  let cursor = 0;
  const boundary = /[.!?…]+["')}\]]*(?:\s+|$)|\n+/g;
  let match;
  while ((match = boundary.exec(buffer))) {
    const end = match.index + match[0].length;
    const sentence = buffer.slice(cursor, end).trim();
    if (sentence) sentences.push(sentence);
    cursor = end;
  }
  const groups = makeSentenceChunks(sentences.join(" "));
  if (groups.length && groups[groups.length - 1].length < 250) {
    const held = groups.pop();
    const trailing = buffer.slice(cursor).trimStart();
    const rest = [held, trailing].filter(Boolean).join(" ");
    if (rest.length > 600) {
      const bounded = makeSentenceChunks(rest);
      chunks.push(...groups);
      chunks.push(...bounded.slice(0, -1));
      return { chunks, rest: bounded[bounded.length - 1] || "" };
    }
    return { chunks: groups, rest };
  }
  chunks.push(...groups);
  let rest = buffer.slice(cursor).trimStart();
  if (rest.length > 600) {
    const bounded = makeSentenceChunks(rest);
    chunks.push(...bounded.slice(0, -1));
    rest = bounded[bounded.length - 1] || "";
  }
  return { chunks, rest };
}

function teardownStreamSpeech() {
  const sp = streamSpeech;
  streamSpeech = null;
  if (!sp) return;
  sp.cancelled = true;
  sp.controllers.forEach((controller) => controller.abort());
  sp.controllers.clear();
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  releaseAudioSource();
  const done = sp.onComplete;
  sp.onComplete = null;
  if (done) done();
}

function beginStreamSpeech(timing = null) {
  teardownStreamSpeech();
  const token = ++speakToken;
  streamSpeech = {
    token,
    timing,
    queue: [],
    index: 0,
    running: false,
    done: false,
    speaking: false,
    cancelled: false,
    controllers: new Set(),
    onComplete: null,
  };
  return streamSpeech;
}

function enqueueStreamSpeech(text) {
  const clean = text.replace(/\[(.*?)\]\(.*?\)/g, "$1").replace(/[*_`#>]/g, "").trim();
  if (!clean) return;
  const chunks = makeSentenceChunks(clean);
  if (!chunks.length) return;
  if (!streamSpeech) beginStreamSpeech();
  const sp = streamSpeech;
  chunks.forEach((chunk) => sp.queue.push({ text: chunk }));
  void drainStreamSpeech();
}

async function drainStreamSpeech() {
  const sp = streamSpeech;
  if (!sp || sp.running) return;
  sp.running = true;
  try {
    while (streamSpeech === sp && sp.index < sp.queue.length && sp.token === speakToken) {
      const item = sp.queue[sp.index++];
      if (!sp.fishFailed && shouldUseFishAudio()) {
        item.promise = fetchFishAudioWithRetry(
          item.text,
          sp.controllers,
          () => sp.token !== speakToken || sp.cancelled || sp.fishFailed,
        );
        item.promise.catch(() => {});
        const nextItem = sp.queue[sp.index];
        if (nextItem) {
          nextItem.promise = fetchFishAudioWithRetry(
            nextItem.text,
            sp.controllers,
            () => sp.token !== speakToken || sp.cancelled || sp.fishFailed,
          );
          nextItem.promise.catch(() => {});
        }
      }
      await playStreamChunk(item, sp);
    }
  } finally {
    if (streamSpeech === sp) {
      sp.running = false;
      if (sp.done && sp.index >= sp.queue.length) completeStreamSpeech();
    }
  }
}

async function playStreamChunk(item, sp) {
  if (sp.token !== speakToken || sp.cancelled) return;
  if (!sp.speaking) {
    sp.speaking = true;
    setState("speaking", "SPECTRA is replying…");
  }
  if (item.promise) {
    try {
      const blob = await item.promise;
      if (sp.token !== speakToken || sp.cancelled) return;
      await playFishAudio(blob);
      consecutiveFishFailures = 0;
      return;
    } catch (error) {
      if (sp.token !== speakToken || sp.cancelled) return;
      sp.fishFailed = true;
      noteFishFailure(error, sp.index);
      sp.controllers.forEach((controller) => controller.abort());
      sp.controllers.clear();
      for (let index = sp.index; index < sp.queue.length; index++) {
        sp.queue[index].promise = null;
      }
    }
  }
  await speakBuiltIn([item.text], sp.token);
}

function finishStreamSpeech() {
  const sp = streamSpeech;
  if (!sp) return Promise.resolve();
  sp.done = true;
  return new Promise((resolve) => {
    sp.onComplete = resolve;
    if (!sp.running && sp.index >= sp.queue.length) completeStreamSpeech();
  });
}

function completeStreamSpeech() {
  const sp = streamSpeech;
  if (!sp) return;
  streamSpeech = null;
  const done = sp.onComplete;
  sp.onComplete = null;
  if (sp.token === speakToken && state === "speaking") setState("idle", voiceNotice || undefined);
  if (done) done();
}

async function readChatStream(response, onDelta, onReplace) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let reply = "";
  let meta = {};
  let failure = null;
  let finished = false;

  while (!finished) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      let event;
      try {
        event = JSON.parse(payload);
      } catch {
        continue;
      }
      if (event.type === "delta" && typeof event.text === "string") {
        reply += event.text;
        onDelta(event.text);
      } else if (event.type === "replace") {
        // SPECTRA searched and rewrote the answer; the first attempt is discarded.
        reply = "";
        if (onReplace) onReplace();
      } else if (event.type === "meta") {
        meta = { ...meta, ...event };
      } else if (event.type === "done") {
        if (typeof event.reply === "string" && event.reply) reply = event.reply;
        meta = { ...meta, ...event };
        finished = true;
        break;
      } else if (event.type === "error") {
        failure = new Error(event.error || "SPECTRA's reply was cut off. Try again.");
        finished = true;
        break;
      }
    }
  }
  try {
    await reader.cancel();
  } catch {}
  if (failure) throw failure;
  return {
    reply: reply.trim(),
    provider: meta.provider || null,
    searched: Boolean(meta.searched),
    timing: meta.timing || null,
  };
}

/* ---------- asking ---------- */
async function ask(text, inputTiming = {}, options = {}) {
  text = text.trim();
  if (!text || state === "thinking" || streamInFlight) return;
  addLine("user", text);
  pushHistory({ role: "user", content: text });
  const requestHistory = history.slice(-10).map((message) => ({ ...message }));
  if (options.revisionDraft) {
    const draft = options.revisionDraft;
    requestHistory[requestHistory.length - 1].content =
      `Revise this email draft using the user's requested changes. Return the revised version by calling draft_email. ` +
      `Contact name: ${draft.recipient}. Subject: ${draft.subject}. Body: ${draft.body}. ` +
      `Requested changes: ${text}`;
  }
  setState("thinking");
  const controller = new AbortController();
  activeRequest = controller;
  const requestStartedAt = performance.now();
  let responseHeadersMs = null;
  let firstTokenMs = null;
  try {
    const requestBody = { messages: requestHistory, userName: getUserName(), stream: true };
    if (pcControlEnabledInput.checked && pcCapabilities) requestBody.pcCapabilities = pcCapabilities;
    const res = await authenticatedFetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
    if (activeRequest !== controller) return;
    responseHeadersMs = performance.now() - requestStartedAt;

    const contentType = res.headers.get("content-type") || "";
    if (res.ok && contentType.includes("text/event-stream") && res.body) {
      streamInFlight = true;
      welcome.hidden = true;
      const line = document.createElement("p");
      line.className = "alice streaming";
      log.append(line);

      let reply = "";
      let speechBuffer = "";
      let speechStarted = false;
      const onDelta = (delta) => {
        if (activeRequest !== controller) return;
        if (firstTokenMs === null) {
          firstTokenMs = Math.round(performance.now() - requestStartedAt);
          setState("speaking", "SPECTRA is replying…");
        }
        reply += delta;
        line.textContent = reply;
        captionEl.textContent = reply.trim();
        line.scrollIntoView({ block: "end" });
        if (!speechStarted) {
          speechStarted = true;
          beginStreamSpeech({ requestStartedAt });
        }
        speechBuffer += delta;
        const { chunks, rest } = takeSpeechChunks(speechBuffer);
        speechBuffer = rest;
        chunks.forEach((chunk) => enqueueStreamSpeech(chunk));
      };

      const result = await readChatStream(res, onDelta, () => {
        reply = "";
        speechBuffer = "";
        speechStarted = false;
        line.textContent = "";
        captionEl.textContent = "";
        if (streamSpeech) teardownStreamSpeech();
      });
      if (activeRequest !== controller) return;
      const finalReply = result.reply;
      if (!finalReply) throw new Error("SPECTRA returned an empty reply.");

      line.classList.remove("streaming");
      line.textContent = finalReply;
      captionEl.textContent = finalReply;
      if (speechStarted) {
        if (speechBuffer.trim()) enqueueStreamSpeech(speechBuffer.trim());
      } else {
        beginStreamSpeech({ requestStartedAt });
        enqueueStreamSpeech(finalReply);
      }
      mirrorLine("alice", finalReply);
      pushHistory({ role: "assistant", content: finalReply });

      console.info("[Alice timing]", {
        source: inputTiming.source || "unknown",
        recognitionMs: inputTiming.recognitionMs == null ? null : Math.round(inputTiming.recognitionMs),
        responseHeadersMs: Math.round(responseHeadersMs),
        firstTokenMs,
        streamed: true,
        provider: result.provider,
        providerMs: Number.isFinite(result.timing && result.timing.providerMs) ? result.timing.providerMs : null,
        serverMs: Number.isFinite(result.timing && result.timing.serverMs) ? result.timing.serverMs : null,
      });

      const speechFinished = finishStreamSpeech();
      streamInFlight = false;
      updateControls();
      void speechFinished.then(resumeListeningAfterSpeech);
      return;
    }

    const data = await res.json().catch(() => ({}));
    if (activeRequest !== controller) return;
    const responseReadyAt = performance.now();
    if (!res.ok) throw new Error(data.error || "Something went wrong. Try again.");
    const proposed = validateClientTool(data.tool);
    console.info("[Alice timing]", {
      source: inputTiming.source || "unknown",
      recognitionMs: inputTiming.recognitionMs == null ? null : Math.round(inputTiming.recognitionMs),
      responseHeadersMs: Math.round(responseHeadersMs),
      requestMs: Math.round(responseReadyAt - requestStartedAt),
      provider: data.provider || null,
      providerMs: Number.isFinite(data.timing && data.timing.providerMs) ? data.timing.providerMs : null,
      serverMs: Number.isFinite(data.timing && data.timing.serverMs) ? data.timing.serverMs : null,
    });
    pushHistory({ role: "assistant", content: data.reply });
    addLine("alice", data.reply);
    if (proposed && proposed.name === "draft_email") {
      const draft = proposed.args;
      pendingItem = { name: "draft_email", args: draft };
      editingDraft = false;
      renderDraftCard();
      void speakAndContinue(
        `To ${draft.recipient}. Subject: ${draft.subject}. ${draft.body} Say send to send it, or cancel.`,
        { requestStartedAt, responseReadyAt },
      );
    } else if (proposed && proposed.name === "set_timer") {
      startTimer(proposed.args);
      void speakAndContinue(data.reply, { requestStartedAt, responseReadyAt });
    } else if (proposed) {
      pendingItem = { name: proposed.name, args: proposed.args };
      editingDraft = false;
      renderDraftCard();
      void speakAndContinue(data.reply, { requestStartedAt, responseReadyAt });
    } else {
      void speakAndContinue(data.reply, { requestStartedAt, responseReadyAt });
    }
  } catch (err) {
    if (activeRequest !== controller) return;
    history.pop();
    scheduleTranscriptSave();
    console.info("[Alice timing]", {
      source: inputTiming.source || "unknown",
      recognitionMs: inputTiming.recognitionMs == null ? null : Math.round(inputTiming.recognitionMs),
      responseHeadersMs: responseHeadersMs == null ? null : Math.round(responseHeadersMs),
      requestMs: Math.round(performance.now() - requestStartedAt),
      outcome: "error",
    });
    const message = err.message || "Can’t reach SPECTRA. Check your connection and try again.";
    if (streamSpeech) teardownStreamSpeech();
    const streamingLine = log.querySelector(".alice.streaming");
    if (streamingLine) {
      if (streamingLine.textContent.trim()) {
        streamingLine.classList.remove("streaming");
      } else {
        streamingLine.remove();
      }
    }
    setState("idle", message, true);
    captionEl.textContent = "";
    if (mode === "conversation") startConversationListening(message, true);
    else if (mode === "standby") startStandbyListening(message, true);
  } finally {
    streamInFlight = false;
    if (activeRequest === controller) activeRequest = null;
    updateControls();
  }
}

// A proposal from the server is re-checked here before it can touch anything:
// the server validates, and the browser validates again against live capabilities.
function validateClientTool(tool) {
  if (!tool || typeof tool !== "object" || !CLIENT_TOOLS[tool.name]) return null;
  const args = tool.args;
  if (tool.name === "draft_email") {
    const draft = validateDraftEmail(args);
    return draft ? { name: "draft_email", args: draft } : null;
  }
  if (tool.name === "pc_action") {
    const action = validatePcAction(args);
    return action ? { name: "pc_action", args: action } : null;
  }
  if (tool.name === "call_contact") {
    const contact = validateCallContact(args && args.contact);
    return contact ? { name: "call_contact", args: contact } : null;
  }
  if (tool.name === "set_timer") {
    const seconds = Number(args && args.seconds);
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3 * 60 * 60) return null;
    const label = typeof args.label === "string" ? args.label.trim().slice(0, 80) : "";
    return { name: "set_timer", args: { seconds: Math.round(seconds), label } };
  }
  if (tool.name === "calendar_create") {
    const event = validateCalendarCreate(args);
    return event ? { name: "calendar_create", args: event } : null;
  }
  if (tool.name === "calendar_delete") {
    const target = validateCalendarDelete(args);
    return target ? { name: "calendar_delete", args: target } : null;
  }
  return null;
}

// The server checks these too: the browser copy only decides what may be shown.
function validateCalendarCreate(value) {
  if (!value || typeof value.title !== "string" || typeof value.date !== "string") return null;
  const title = value.title.replace(/\s+/g, " ").trim().slice(0, 160);
  if (title.length < 2) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value.date)) return null;

  const isClock = (clock) => typeof clock === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(clock);
  const start = typeof value.start === "string" ? value.start.trim() : "";
  let end = typeof value.end === "string" ? value.end.trim() : "";
  if (!start) {
    if (end) return null;
    return {
      title,
      date: value.date,
      start: "",
      end: "",
      location: typeof value.location === "string" ? value.location.trim().slice(0, 160) : "",
      description: typeof value.description === "string" ? value.description.trim().slice(0, 1000) : "",
      allDay: true,
    };
  }
  if (!isClock(start)) return null;
  if (!end) {
    const [hours, minutes] = start.split(":").map(Number);
    const total = Math.min(23 * 60 + 59, hours * 60 + minutes + 60);
    end = `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }
  if (!isClock(end) || end <= start) return null;
  return {
    title,
    date: value.date,
    start,
    end,
    location: typeof value.location === "string" ? value.location.trim().slice(0, 160) : "",
    description: typeof value.description === "string" ? value.description.trim().slice(0, 1000) : "",
    allDay: false,
  };
}

function validateCalendarDelete(value) {
  if (!value || typeof value.title !== "string") return null;
  const title = value.title.replace(/\s+/g, " ").trim().slice(0, 160);
  if (title.length < 2) return null;
  const date = typeof value.date === "string" ? value.date.trim() : "";
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return { title, date };
}

// Names only: a number here would put a phone number into the transcript, and the
// number itself is resolved by the server once the user confirms.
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
  if (!recipient || recipient.length > 120 || recipient.includes("@") || !subject ||
      subject.length > 150 || !body || body.length > 3000) {
    return null;
  }
  return { recipient, subject, body };
}

// The number never reaches the model: it is fetched only for a card the user is
// already looking at, and only from the server's own contact list.
async function resolveContactNumber(item) {
  if (!item || item.lookingUp) return item;
  item.lookingUp = true;
  delete item.error;
  try {
    const res = await authenticatedFetch("/api/call-contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contact: item.args.contact }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && typeof data.tel === "string") {
      item.number = data.number;
      item.tel = data.tel;
    } else if (data.error === "unknown_contact") {
      item.error = `No number is saved for ${item.args.contact}. Add it to PHONE_CONTACTS_JSON on the server.`;
    } else if (data.error === "calls_not_configured") {
      item.error = "Calling is not configured on the server yet.";
    } else {
      item.error = "The number could not be looked up.";
    }
  } catch {
    item.error = "The number could not be looked up.";
  }
  item.lookingUp = false;
  if (pendingItem === item) renderDraftCard();
  return item;
}

function dialPendingContact(options = {}) {
  if (!pendingItem || pendingItem.name !== "call_contact") return;
  const tel = pendingItem.tel;
  if (!tel) {
    announceStatus(pendingItem.error || "The number isn't ready yet.", true);
    return;
  }
  const contact = pendingItem.args.contact;
  pendingItem = null;
  editingDraft = false;
  removeDraftCard();
  addLine("alice", `Opening the dialer for ${contact}.`);
  if (options.announce !== false) sayToUser(`The dialer is opening for ${contact}. I am not on the call.`);
  try {
    window.location.href = tel;
  } catch {
    announceStatus("Your browser would not open the dialer. The number is above.", true);
  }
}

async function sendPendingDraft(options = {}) {
  if (!pendingItem || pendingItem.name !== "draft_email" || state === "thinking" || streamInFlight) return false;
  unlockAudio();
  const draft = { ...pendingItem.args };
  const announce = options.announce !== false;
  if (!liveVoiceActive()) setState("thinking", "Sending email…");
  try {
    const res = await authenticatedFetch("/api/send-email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draft),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Email could not be sent. Try again.");
    pendingItem = null;
    editingDraft = false;
    removeDraftCard();
    addLine("alice", "Sent.");
    if (liveVoiceActive()) setState("listening");
    if (announce) sayToUser("The email was sent.");
    return true;
  } catch (error) {
    if (liveVoiceActive()) setState("listening");
    setState("idle", error.message || "Email could not be sent. Try again.", true);
    if (mode === "conversation") startConversationListening(error.message, true);
    else if (mode === "standby") startStandbyListening(error.message, true);
    return false;
  }
}

// One sentence the user can act on, chosen from the route's own error code.
function calendarErrorMessage(data, fallback) {
  if (data && data.error === "calendar_not_configured") return "Your calendar isn't connected on the server yet.";
  if (data && data.error === "calendar_read_only") return "Adding or deleting events needs the Google OAuth credentials, not an API key.";
  if (data && data.error === "calendar_write_failed") return data.message || fallback;
  if (data && data.error === "event") return "That event was not valid; ask again with a title and a day.";
  return fallback;
}

// One calendar write: the POST, the sentence on success, and the honest error otherwise.
// Both cards end up here, so the add and the delete cannot drift apart.
async function runCalendarWrite({ body, thinking, done, failed, options }) {
  if (!liveVoiceActive()) setState("thinking", thinking);
  try {
    const res = await authenticatedFetch("/api/calendar", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(calendarErrorMessage(data, failed));
    pendingItem = null;
    editingDraft = false;
    removeDraftCard();
    addLine("alice", done);
    if (liveVoiceActive()) setState("listening");
    if (options.announce !== false) sayToUser(done);
    return true;
  } catch (error) {
    if (liveVoiceActive()) setState("listening");
    setState("idle", error.message || failed, true);
    if (mode === "conversation") startConversationListening(error.message, true);
    else if (mode === "standby") startStandbyListening(error.message, true);
    return false;
  }
}

async function confirmPendingCalendarCreate(options = {}) {
  if (!pendingItem || pendingItem.name !== "calendar_create" || state === "thinking" || streamInFlight) return false;
  unlockAudio();
  const event = { ...pendingItem.args };
  const when = event.allDay ? `${event.date}, all day` : `${event.date}, ${event.start} to ${event.end}`;
  return runCalendarWrite({
    body: { action: "create", ...event },
    thinking: "Adding to the calendar…",
    done: `Added "${event.title}" to your calendar for ${when}.`,
    failed: "The event was not added.",
    options,
  });
}

// A delete acts on an event id, never on a title: the list for that day is fetched and
// the matching event is found here, so the model never sees or supplies an id.
async function resolveCalendarTarget(item) {
  if (!item || item.lookingUp) return item;
  item.lookingUp = true;
  delete item.error;
  try {
    const res = await authenticatedFetch("/api/calendar", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list", when: item.args.date || "" }),
    });
    const data = await res.json().catch(() => ({}));
    const events = Array.isArray(data.events) ? data.events : [];
    const wanted = item.args.title.toLowerCase();
    const matches = events.filter((event) => {
      if (!event || !event.id) return false;
      const title = String(event.title || "").toLowerCase();
      return title === wanted || title.includes(wanted) || wanted.includes(title);
    });
    if (matches.length === 1) {
      item.event = matches[0];
    } else if (matches.length > 1) {
      item.error = `More than one event matches: ${matches.map((event) => `${event.title} (${event.when})`).join("; ")}. Say which one to delete.`;
    } else if (data.error === "calendar_not_configured") {
      item.error = "Your calendar isn't connected on the server yet.";
    } else {
      item.error = `No event called "${item.args.title}" was found${item.args.date ? ` on ${item.args.date}` : " in the next seven days"}.`;
    }
  } catch {
    item.error = "The calendar could not be read.";
  }
  item.lookingUp = false;
  if (pendingItem === item) renderDraftCard();
  return item;
}

async function confirmPendingCalendarDelete(options = {}) {
  if (!pendingItem || pendingItem.name !== "calendar_delete" || state === "thinking" || streamInFlight) return false;
  const target = pendingItem.event;
  if (!target) {
    setState("idle", pendingItem.error || "The event has not been matched yet.", true);
    return false;
  }
  unlockAudio();
  return runCalendarWrite({
    body: { action: "delete", eventId: target.id, title: target.title },
    thinking: "Deleting from the calendar…",
    done: `Deleted "${target.title}" from your calendar.`,
    failed: "The event was not deleted.",
    options,
  });
}

function confirmPendingPcAction(options = {}) {
  if (!pendingItem || pendingItem.name !== "pc_action" || state === "thinking" || streamInFlight) return;
  if (PC_POWER_ACTIONS.includes(pendingItem.args.action)) {
    if (pendingItem.awaitingPowerConfirmation) {
      void runPendingPcAction(options);
      return;
    }
    pendingItem.awaitingPowerConfirmation = true;
    renderDraftCard();
    const phrase = `confirm ${pendingItem.args.action}`;
    const message = pendingItem.args.action === "shutdown"
      ? `This will immediately shut down your PC. Unsaved work may be lost. Say "${phrase}" or press Shut down now.`
      : `This will immediately restart your PC. Unsaved work may be lost. Say "${phrase}" or press Restart now.`;
    addLine("alice", message);
    if (options.announce !== false) sayToUser(message);
    return;
  }
  void runPendingPcAction(options);
}

async function runPendingPcAction(options = {}) {
  if (!pendingItem || pendingItem.name !== "pc_action" || state === "thinking" || streamInFlight) return "";
  unlockAudio();
  const pcAction = validatePcAction(pendingItem.args);
  if (!pcAction) {
    cancelPendingItem(false);
    announceStatus("That PC action is no longer available.", true);
    return;
  }
  const announce = options.announce !== false;
  pendingItem = null;
  editingDraft = false;
  removeDraftCard();
  setState("thinking", "Running PC action…");

  let message;
  try {
    const helperUrl = getPcHelperUrl();
    const pairingToken = pcHelperTokenInput.value.trim();
    let response;
    try {
      response = await fetch(`${helperUrl}/run`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${pairingToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: pcAction.action,
          target: pcAction.target || "",
          ...(pcAction.text ? { text: pcAction.text } : {}),
          ...(pcAction.url ? { url: pcAction.url } : {}),
        }),
        redirect: "error",
      });
    } catch {
      throw new Error("The PC helper is unreachable.");
    }

    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok !== true) {
      throw new Error(response.status === 401
        ? "The PC helper rejected the pairing token. Check it in Settings."
        : result.message || "The PC action could not be completed.");
    }
    message = typeof result.message === "string" ? result.message : "Done.";
  } catch (error) {
    message = error.message || "The PC action could not be completed.";
    setState("idle", message, true);
  }

  addLine("alice", message);
  if (liveVoiceActive()) setState("listening");
  if (announce) sayToUser(message);
  return message;
}

function handleMessage(text, inputTiming = {}) {
  text = text.trim();
  if (!text) return;
  if (!liveVoiceEnabled() && (state === "thinking" || streamInFlight)) return;
  if (mode === "conversation" && CONVERSATION_END_PATTERN.test(text)) {
    setMode("tap", "Conversation mode off.");
    return;
  }
  if (rec) stopListening();
  stopSpeaking();
  if (!pendingItem && (!liveVoiceEnabled() || !liveVoiceActive()) && handleReminderCommand(text)) return;
  if (!pendingItem && (!liveVoiceEnabled() || !liveVoiceActive()) && handleMemoryCommand(text)) return;
  // With live voice on, a typed message is another turn in the same conversation.
  if (liveVoiceEnabled()) {
    sendLiveText(text);
    return;
  }
  if (
    !pendingItem &&
    pcControlEnabledInput.checked &&
    pcCapabilitiesUnavailable &&
    /\b(open|launch|start|visit|browse|navigate|go\s+to|close|quit|exit|play|pause|next|previous|skip|volume|mute|lock|show|brightness|dim|brighter|microphone|mic|shut(?:\s+down)?|restart|reboot)\b/i.test(text)
  ) {
    const message = "Can't reach the PC helper. Is it running?";
    addLine("user", text);
    pushHistory({ role: "user", content: text }, { role: "assistant", content: message });
    addLine("alice", message);
    setState("idle", message, true);
    void speakAndContinue(message);
    return;
  }
  if (!pendingItem) {
    ask(text, inputTiming);
    return;
  }

  if (CANCELLATION_PATTERN.test(text)) {
    cancelPendingItem(text);
  } else if (pendingItem.name === "set_timer") {
    // A running timer is not a pending decision: anything said is a new request.
    ask(text, inputTiming);
  } else if (pendingItem.name === "pc_action" && pendingItem.awaitingPowerConfirmation) {
    const phrase = `confirm ${pendingItem.args.action}`;
    const spoken = text.trim().replace(/[.!?]+$/, "").trim().toLowerCase();
    if (spoken === phrase || spoken === `${phrase} please`) {
      addLine("user", text);
      void runPendingPcAction();
    } else {
      if (PC_CONFIRMATION_PATTERN.test(text)) addLine("user", text);
      const request = `To continue, say "${phrase}" or press the confirmation button.`;
      addLine("alice", request);
      void speakAndContinue(request);
    }
  } else if (pendingItem.name === "call_contact" && CONFIRMATION_PATTERN.test(text)) {
    addLine("user", text);
    dialPendingContact();
  } else if (pendingItem.name === "draft_email" && CONFIRMATION_PATTERN.test(text)) {
    addLine("user", text);
    sendPendingDraft();
  } else if (pendingItem.name === "pc_action" && PC_CONFIRMATION_PATTERN.test(text)) {
    addLine("user", text);
    confirmPendingPcAction();
  } else if (pendingItem.name === "draft_email") {
    ask(text, inputTiming, { revisionDraft: pendingItem.args });
  } else if (pendingItem.name === "calendar_create" && CONFIRMATION_PATTERN.test(text)) {
    addLine("user", text);
    confirmPendingCalendarCreate();
  } else if (pendingItem.name === "calendar_delete" && CONFIRMATION_PATTERN.test(text)) {
    addLine("user", text);
    confirmPendingCalendarDelete();
  } else {
    ask(text, inputTiming);
  }
}

/* ---------- listening ---------- */
function createRecognition(continuous) {
  const recognition = new SR();
  recognition.lang = "en-US";
  recognition.continuous = continuous;
  recognition.interimResults = true;
  return recognition;
}

function stopListening() {
  clearTimeout(conversationRetryTimer);
  clearTimeout(standbyRestartTimer);
  conversationRetryTimer = null;
  standbyRestartTimer = null;
  const current = rec;
  rec = null;
  standbyListeningForCommand = false;
  if (current) {
    current.onresult = null;
    current.onerror = null;
    current.onend = null;
    try { current.abort(); } catch {}
  }
  if (state === "listening") setState("idle");
}

function recognitionErrorMessage(error) {
  return {
    "not-allowed": "Microphone is blocked. Allow microphone access in your browser’s site settings.",
    "service-not-allowed": "Microphone is blocked. Allow microphone access in your browser’s site settings.",
    "no-speech": "Didn’t catch that. Tap and try again.",
    "network": "Speech recognition needs an internet connection. Check it and try again.",
    "audio-capture": "No microphone found. Plug one in or type below.",
    "language-not-supported": "English speech recognition isn’t supported by this browser.",
  }[error] || "Voice input stopped unexpectedly. Tap to try again.";
}

function startTapListening() {
  if (!SR) {
    setState("idle", "Voice input isn’t supported in this browser. Use Chrome or Edge, or type below.", true);
    box.focus();
    return;
  }
  if (rec) return;

  let finalText = "", failed = false;
  const recognitionStartedAt = performance.now();
  let recognition;
  try {
    recognition = createRecognition(false);
  } catch {
    setState("idle", "Voice input couldn’t start. Try typing instead.", true);
    return;
  }
  rec = recognition;
  recognition.onresult = (event) => {
    let interim = "";
    for (let index = event.resultIndex; index < event.results.length; index++) {
      const transcript = event.results[index][0].transcript;
      if (event.results[index].isFinal) finalText += transcript;
      else interim += transcript;
    }
    if (interim) statusEl.textContent = interim;
  };
  recognition.onerror = (event) => {
    if (rec !== recognition) return;
    failed = true;
    console.info("[Alice timing]", {
      source: "voice",
      recognitionMs: Math.round(performance.now() - recognitionStartedAt),
      outcome: "recognition-error",
      error: event.error,
    });
    setState("idle", recognitionErrorMessage(event.error), event.error !== "no-speech");
  };
  recognition.onend = () => {
    if (rec !== recognition) return;
    rec = null;
    if (failed) return;
    if (finalText.trim()) {
      handleMessage(finalText, { source: "voice", recognitionMs: performance.now() - recognitionStartedAt });
    } else {
      console.info("[Alice timing]", {
        source: "voice",
        recognitionMs: Math.round(performance.now() - recognitionStartedAt),
        outcome: "no-speech",
      });
      setState("idle", "Didn’t catch that. Tap and try again.");
    }
  };
  setState("listening");
  try {
    recognition.start();
  } catch {
    if (rec === recognition) rec = null;
    setState("idle", "Voice input couldn’t start. Try typing instead.", true);
  }
}

function startConversationListening(statusMessage, isError = false) {
  if (mode !== "conversation" || !SR || rec || state === "thinking" || state === "speaking") return;
  clearTimeout(conversationRetryTimer);
  conversationRetryTimer = null;

  let finalText = "";
  const recognitionStartedAt = performance.now();
  let recognition;
  try {
    recognition = createRecognition(false);
  } catch {
    setMode("tap", "Conversation mode couldn’t start. Try typing instead.", true);
    return;
  }
  rec = recognition;
  recognition.onresult = (event) => {
    let interim = "";
    for (let index = event.resultIndex; index < event.results.length; index++) {
      const transcript = event.results[index][0].transcript;
      if (event.results[index].isFinal) finalText += transcript;
      else interim += transcript;
    }
    if (interim) statusEl.textContent = interim;
  };
  recognition.onerror = (event) => {
    if (rec !== recognition || event.error === "no-speech") return;
    console.info("[Alice timing]", {
      source: "voice",
      recognitionMs: Math.round(performance.now() - recognitionStartedAt),
      outcome: "recognition-error",
      error: event.error,
    });
    setMode("tap", recognitionErrorMessage(event.error), true);
  };
  recognition.onend = () => {
    if (rec !== recognition) return;
    rec = null;
    if (mode !== "conversation") return;
    if (finalText.trim()) {
      conversationNoSpeechRetries = 0;
      handleMessage(finalText, { source: "voice", recognitionMs: performance.now() - recognitionStartedAt });
    } else if (conversationNoSpeechRetries < 3) {
      conversationNoSpeechRetries++;
      setState("idle", "Conversation mode on. Retrying…");
      conversationRetryTimer = setTimeout(() => startConversationListening(), 300);
    } else {
      setMode("tap", "Paused. Tap to continue.");
    }
  };
  setState("listening", statusMessage || "Conversation mode on. Listening.", isError);
  try {
    recognition.start();
  } catch {
    if (rec === recognition) rec = null;
    setMode("tap", "Conversation mode couldn’t start. Try typing instead.", true);
  }
}

function scheduleStandbyRestart() {
  if (mode !== "standby" || state === "thinking" || state === "speaking") return;
  const now = Date.now();
  if (!standbyRestartWindowStarted || now - standbyRestartWindowStarted > 15000) {
    standbyRestartWindowStarted = now;
    standbyRestartCount = 0;
  }
  if (standbyRestartCount >= 5) {
    setMode("tap", "Standby stopped after repeated microphone restarts. Tap to try again.", true);
    return;
  }
  standbyRestartCount++;
  setState("idle", "Standby reconnecting…");
  standbyRestartTimer = setTimeout(() => {
    standbyRestartTimer = null;
    startStandbyListening();
  }, Math.min(250 * standbyRestartCount, 1000));
}

function stripWakeWord(text) {
  return text.replace(WAKE_WORD_PATTERN, "").replace(/^[\s,.:;!?-]+/, "").trim();
}

function isWakeUpCommand(text) {
  return /^(?:(?:please|hey|okay|ok)\s+)?wake\s+up(?:\s+please)?[.!?]*$/i.test(text.trim());
}

function buildWakeGreeting() {
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const name = userNameInput.value.trim() || "sir";
  const checks = [
    navigator.onLine ? "network reported online" : "network reported offline",
    SR ? "voice input available" : "voice input unavailable",
    "speechSynthesis" in window ? "voice output available" : "voice output unavailable",
  ];
  const checksPassed = navigator.onLine && SR && "speechSynthesis" in window;
  const status = checksPassed
    ? "The browser reports network online; voice diagnostics passed."
    : `Diagnostics complete: ${checks.join(", ")}.`;
  return `${greeting}, ${name}. ${status} I’m at your service. What are we working on today?`;
}

function handleStandbyFailure(event, recognition) {
  if (rec !== recognition || event.error === "no-speech" || event.error === "aborted") return;
  standbyFailureCount++;
  const message = recognitionErrorMessage(event.error);
  if (
    ["not-allowed", "service-not-allowed", "audio-capture", "language-not-supported"].includes(event.error) ||
    standbyFailureCount >= 3
  ) {
    setMode("tap", `Standby stopped. ${message}`, true);
  } else {
    announceStatus(`Standby is having trouble. ${message}`, true);
  }
}

function startStandbyListening(statusMessage, isError = false) {
  if (mode !== "standby" || !SR || rec || standbyListeningForCommand || state === "thinking" || state === "speaking") return;
  clearTimeout(standbyRestartTimer);
  standbyRestartTimer = null;

  let recognition;
  try {
    recognition = createRecognition(true);
  } catch {
    setMode("tap", "Standby couldn’t start in this browser. Tap to try again.", true);
    return;
  }
  rec = recognition;
  recognition.onresult = (event) => {
    for (let index = event.resultIndex; index < event.results.length; index++) {
      if (!event.results[index].isFinal) continue;
      const transcript = event.results[index][0].transcript.trim();
      if (!transcript) continue;
      standbyFailureCount = 0;
      if (!WAKE_WORD_PATTERN.test(transcript)) continue;

      const command = stripWakeWord(transcript);
      stopListening();
      if (command) {
        if (isWakeUpCommand(command)) {
          awaitingStandbyCommand = true;
          void speakAndContinue(buildWakeGreeting());
        } else {
          awaitingStandbyCommand = false;
          handleMessage(command, { source: "standby" });
        }
      } else {
        awaitingStandbyCommand = true;
        void speakAndContinue("Yes?");
      }
      return;
    }
  };
  recognition.onerror = (event) => handleStandbyFailure(event, recognition);
  recognition.onend = () => {
    if (rec !== recognition) return;
    rec = null;
    if (mode !== "standby") return;
    scheduleStandbyRestart();
  };
  setState("listening", statusMessage || "Standby mode on. Say “SPECTRA” to begin.", isError);
  try {
    recognition.start();
  } catch {
    if (rec === recognition) rec = null;
    setMode("tap", "Standby couldn’t start in this browser. Tap to try again.", true);
  }
}

function startStandbyCommandListening() {
  if (mode !== "standby" || !SR || rec || state === "thinking" || state === "speaking") return;
  awaitingStandbyCommand = false;
  standbyListeningForCommand = true;

  let recognition;
  try {
    recognition = createRecognition(false);
  } catch {
    standbyListeningForCommand = false;
    setMode("tap", "Standby couldn’t listen for a command. Tap to try again.", true);
    return;
  }
  rec = recognition;
  recognition.onresult = (event) => {
    for (let index = event.resultIndex; index < event.results.length; index++) {
      if (!event.results[index].isFinal) continue;
      const transcript = event.results[index][0].transcript.trim();
      if (!transcript) continue;
      const command = stripWakeWord(transcript) || transcript;
      stopListening();
      standbyFailureCount = 0;
      handleMessage(command, { source: "standby" });
      return;
    }
  };
  recognition.onerror = (event) => handleStandbyFailure(event, recognition);
  recognition.onend = () => {
    if (rec !== recognition) return;
    rec = null;
    standbyListeningForCommand = false;
    if (mode === "standby") scheduleStandbyRestart();
  };
  setState("listening", "Standby: listening for your command");
  try {
    recognition.start();
  } catch {
    if (rec === recognition) rec = null;
    standbyListeningForCommand = false;
    setMode("tap", "Standby couldn’t listen for a command. Tap to try again.", true);
  }
}

function setMode(nextMode, announcement, isError = false) {
  if (liveVoiceEnabled()) return;
  if (nextMode === mode) return;
  if (nextMode !== "tap" && !SR) {
    stopListening();
    mode = "tap";
    updateModeUI();
    const message = `${nextMode === "standby" ? "Standby" : "Conversation"} mode isn’t supported in this browser.`;
    if (state === "thinking" || state === "speaking") announceStatus(message, true);
    else setState("idle", message, true);
    return;
  }

  stopListening();
  mode = nextMode;
  conversationNoSpeechRetries = 0;
  awaitingStandbyCommand = false;
  if (nextMode !== "standby") {
    standbyFailureCount = 0;
    standbyRestartCount = 0;
    standbyRestartWindowStarted = 0;
  }
  updateModeUI();
  const busy = state === "thinking" || state === "speaking";
  const message = announcement || (nextMode === "tap"
    ? "Tap mode on."
    : nextMode === "conversation"
      ? "Conversation mode on."
      : "Standby mode on.");
  if (busy) {
    announceStatus(message, isError);
    return;
  }
  if (nextMode === "tap") {
    setState("idle", message, isError);
  } else if (nextMode === "conversation") {
    startConversationListening(`${message} Listening.`, isError);
  } else {
    startStandbyListening("Standby mode on. Say “SPECTRA” to begin.", isError);
  }
}

modeButtons.forEach((button) => {
  button.addEventListener("click", () => {
    unlockAudio();
    const nextMode = button.dataset.mode;
    if (nextMode === "standby" && SR && !standbyNoticeShown) {
      standbyNotice.hidden = false;
      standbyNoticeShown = true;
    }
    setMode(nextMode);
  });
});
$("#dismiss-standby-notice").addEventListener("click", () => {
  standbyNotice.hidden = true;
});

orb.addEventListener("click", () => {
  unlockAudio();
  if (liveVoiceEnabled()) {
    handleLiveOrb();
    return;
  }
  if (state === "thinking") return;
  if (state === "listening") {
    if (mode === "conversation") setMode("tap", "Conversation mode off.");
    else if (mode === "standby") setMode("tap", "Standby mode off.");
    else if (rec) {
      try { rec.stop(); } catch { stopListening(); }
    }
  } else if (state === "speaking") {
    stopSpeaking();
    if (mode === "tap") startTapListening();
  } else if (mode === "tap") {
    startTapListening();
  } else if (mode === "conversation") {
    startConversationListening();
  } else {
    startStandbyListening();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (liveVoiceActive()) {
    if (liveSession.status === "speaking") liveSession.interrupt();
    else stopLiveVoice("Live voice off.");
    return;
  }
  if (state === "speaking") stopSpeaking();
  if (mode !== "tap") setMode("tap", "Hands-free mode off.");
  else if (state === "listening") stopListening();
});

$("#voice").addEventListener("change", (e) => {
  unlockAudio();
  store.set("aliceVoice", e.target.value);
  void speakAndContinue("Hi, I’m SPECTRA.");
});

function sendTyped() {
  unlockAudio();
  const text = box.value;
  if (!text.trim()) return;
  if (!liveVoiceEnabled() && (state === "thinking" || streamInFlight)) return;
  box.value = "";
  box.style.height = "";
  updateControls();
  if (currentView === "text") box.focus({ preventScroll: true });
  handleMessage(text, { source: "typed" });
}

box.addEventListener("input", () => {
  box.style.height = "auto";
  box.style.height = `${Math.min(box.scrollHeight, 180)}px`;
  updateControls();
});
sendButton.addEventListener("click", sendTyped);
// Touch keyboards have no Shift key, so Enter there adds a line and the send
// button sends. On a keyboard, Enter sends and Shift + Enter adds a line.
function typingOnTouchScreen() {
  return window.matchMedia?.("(pointer: coarse)").matches === true;
}

box.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  if (typingOnTouchScreen()) return;
  e.preventDefault();
  sendTyped();
});

document.querySelectorAll("[data-prompt]").forEach((button) => {
  button.addEventListener("click", () => {
    if (state !== "thinking") {
      unlockAudio();
      handleMessage(button.dataset.prompt, { source: "suggestion" });
    }
  });
});

// The browser only fires `beforeinstallprompt` when SPECTRA can really be
// installed, so the button stays hidden everywhere else instead of promising an
// install the browser will refuse. A prompt event may be used once and only from a
// user gesture, so it is kept until the click and the button is hidden then.
const installButton = $("#install-app");
let installPrompt = null;

function setInstallVisible(visible) {
  installButton.hidden = !visible;
}

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  setInstallVisible(true);
});

installButton.addEventListener("click", async () => {
  const prompt = installPrompt;
  if (!prompt) return;
  installPrompt = null;
  setInstallVisible(false);
  prompt.prompt();
  await prompt.userChoice.catch(() => null);
});

window.addEventListener("appinstalled", () => {
  installPrompt = null;
  setInstallVisible(false);
});

$("#new-chat").addEventListener("click", () => {
  if (activeRequest) {
    activeRequest.abort();
    activeRequest = null;
  }
  stopListening();
  stopSpeaking();
  if (liveVoiceActive()) stopLiveVoice("Live voice off.");
  streamInFlight = false;
  clearHistory();
  pendingItem = null;
  editingDraft = false;
  removeDraftCard();
  log.replaceChildren();
  voiceLog.replaceChildren();
  captionEl.textContent = "";
  welcome.hidden = false;
  box.value = "";
  box.style.height = "";
  setState("idle");
  if (currentView === "text") box.focus();
  if (mode === "conversation") startConversationListening();
  else if (mode === "standby") startStandbyListening();
});

/* ---------- live voice ---------- */
// One Gemini Live session per tap. The server decides the model, the voice, the
// instruction and the tools; the browser only carries audio and shows the cards.
// If anything fails to start, the old tap-and-transcribe path takes over, so a
// missing key or a blocked microphone is an inconvenience rather than a dead end.
function liveVoiceEnabled() {
  return Boolean(LIVE_SUPPORTED && liveToggle && liveToggle.checked);
}

function liveVoiceActive() {
  return Boolean(liveSession && liveSession.active);
}

// Anything SPECTRA needs to say without the model's help (a result, a warning)
// goes into the live conversation so it is spoken in Gemini's voice.
function sayToUser(text, timing = null) {
  if (liveVoiceActive() && typeof liveSession.sendTurn === "function") {
    liveSession.sendTurn(text);
    return;
  }
  void speakAndContinue(text, timing);
}

function liveStatusText() {
  if (!LIVE_SUPPORTED) return "Live voice: needs Chrome or Edge, a microphone, and https or localhost.";
  return liveVoiceEnabled()
    ? "Live voice: ready. Tap the orb and talk."
    : "Live voice: off. The built-in tap voice is used instead.";
}

function handleLiveOrb() {
  if (!liveVoiceActive()) {
    void startLiveVoice();
    return;
  }
  if (liveSession.status === "speaking") {
    liveSession.interrupt();
    return;
  }
  stopLiveVoice("Live voice off.");
}

async function startLiveVoice(options = {}) {
  if (liveSession || state === "thinking" || streamInFlight) return liveSession;
  if (!LIVE_SUPPORTED) {
    setState("idle", "Live voice needs Chrome or Edge, a microphone, and https or localhost.", true);
    return null;
  }
  await loadMemory();
  unlockAudio();
  stopSpeaking();
  if (rec) stopListening();

  const session = window.AliceLive.create({
    getUserName,
    getPcEnabled: () => pcControlEnabledInput.checked,
    getMemoryFacts: () => memory.facts.map((fact) => fact.text),
    getMemoryTranscript: () => history.slice(-12).map((entry) => ({
      role: entry.role,
      content: entry.content.slice(0, 800),
    })),
    onState: (next) => {
      if (liveSession !== session) return;
      if (liveStatusEl) liveStatusEl.textContent = `Live voice: ${next}`;
      if (next === "listening") setState("listening", "Listening. Just talk.");
      else if (next === "speaking") setState("speaking");
      else if (next === "connecting") setState("thinking", "Connecting live voice…");
      else setState("idle");
    },
    onStatus: (message, isError) => {
      if (liveSession !== session) return;
      announceStatus(message, isError === true);
    },
    onAudioLevel: (level, source) => {
      const bounded = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
      if (source === "input") orbInputLevel = bounded;
      else if (source === "output") orbOutputLevel = bounded;
    },
    onUserTranscript: (text, final) => {
      if (liveSession !== session) return;
      if (final) {
        addLine("user", text, { mirror: false });
        pushHistory({ role: "user", content: text });
      }
      else if (state === "listening") statusEl.textContent = text;
    },
    onAssistantTranscript: (text, final) => {
      if (liveSession !== session) return;
      // No captions in voice mode: the text belongs to the Text view.
      captionEl.textContent = "";
      if (final) {
        addLine("alice", text, { mirror: false });
        pushHistory({ role: "assistant", content: text });
      }
    },
    onToolCall: (call) => handleLiveToolCall(call),
    onEnded: (message) => {
      if (liveSession === session) liveSession = null;
      captionEl.textContent = "";
      setState("idle", message || "Live voice off.");
    },
  });

  liveSession = session;
  try {
    await session.start();
    return session;
  } catch (error) {
    if (liveSession === session) liveSession = null;
    const message = (error && error.message) || "Live voice couldn’t start.";
    if (liveStatusEl) liveStatusEl.textContent = `Live voice: ${message}`;
    setState("idle", message, true);
    // A refusal here (no key, no microphone, old browser) must not cost the user
    // their voice input: the standard pipeline starts instead.
    if (options.tapFallback !== false && SR) startTapListening();
    return null;
  }
}

// Typed messages join the live conversation when it is on, so text mode speaks
// back in Gemini's voice instead of switching to a different pipeline mid-chat.
function sendLiveText(text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  if (liveSession) {
    addLine("user", clean, { mirror: false });
    pushHistory({ role: "user", content: clean });
    liveSession.sendTurn(clean);
    return;
  }
  void startLiveVoice({ tapFallback: false }).then((session) => {
    if (session) {
      addLine("user", clean, { mirror: false });
      pushHistory({ role: "user", content: clean });
      session.sendTurn(clean);
    }
    else ask(clean, { source: "typed" });
  });
}

function stopLiveVoice(reason) {
  const session = liveSession;
  if (!session) {
    setState("idle", reason || "Live voice off.");
    return;
  }
  session.stop(reason);
}

// Every proposal is re-checked in the browser against the live PC capabilities,
// exactly as the confirmed chat flow does. Nothing here runs on the model's word.
async function handleLiveToolCall(call) {
  const name = call && call.name;
  const args = (call && call.args) || {};
  const batch = call && call.batch;

  if (name === "remember_fact") {
    const text = sanitizeMemoryText(args.text);
    if (!text) return { result: "invalid_memory: ask the user to give a short fact without an email address or link." };
    try {
      await rememberFact(text);
      return { result: `Saved memory: ${text}` };
    } catch {
      return { result: "The memory could not be saved. Tell the user it was not saved." };
    }
  }

  if (name === "recall_memory") {
    await loadMemory();
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const matches = query
      ? memory.facts.filter((fact) => fact.text.toLowerCase().includes(query))
      : memory.facts;
    const facts = matches.length ? matches : query ? memory.facts : [];
    if (!facts.length) return { result: "No saved memories are available." };
    const text = facts.map((fact) => fact.text).join("\n").slice(0, 6000);
    return { result: `Saved memories:\n${text}` };
  }

  if (name === "forget_memory") {
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    if (query.length < 2) return { result: "invalid_memory_query" };
    const matches = memory.facts.filter((fact) => fact.text.toLowerCase().includes(query));
    if (!matches.length) return { result: "No saved memory matched that phrase." };
    if (matches.length > 1) {
      return { result: `More than one memory matched. Ask which one to forget: ${matches.map((fact) => fact.text).join("; ")}` };
    }
    try {
      await forgetFact(matches[0].id);
      return { result: `Forgotten memory: ${matches[0].text}` };
    } catch {
      return { result: "The memory could not be deleted. Tell the user it was not forgotten." };
    }
  }

  if (name === "forget_all_memories") {
    try {
      await forgetAllFacts();
      return { result: "All saved memories were cleared." };
    } catch {
      return { result: "The memories could not be cleared. Tell the user they were not deleted." };
    }
  }

  if (name === "web_search") {
    const query = typeof args.query === "string" ? args.query.trim().slice(0, 300) : "";
    if (!query) return { result: "empty_query" };
    try {
      const res = await authenticatedFetch("/api/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { result: "Search is unavailable right now; tell the user that instead of guessing." };
      if (!data.summary) return { result: "No results came back; say you are not sure rather than guessing." };
      return { result: data.summary };
    } catch {
      return { result: "Search failed; tell the user search is unavailable right now." };
    }
  }

  if (name === "bible_verse") {
    const reference = typeof args.reference === "string" ? args.reference.trim().slice(0, 120) : "";
    const topic = typeof args.topic === "string" ? args.topic.trim().slice(0, 120) : "";
    if (!reference && !topic) return { result: "bible_query: ask for a reference such as John 3:16, or a topic." };
    try {
      const res = await authenticatedFetch("/api/bible", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reference ? { reference } : { topic }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { result: "The Bible lookup is unavailable right now; tell the user that instead of quoting from memory." };
      if (!data.summary) return { result: "No verse came back; say you could not retrieve it rather than quoting from memory." };
      return { result: data.summary };
    } catch {
      return { result: "The Bible lookup failed; say so rather than quoting from memory." };
    }
  }

  if (name === "define_word") {
    const word = typeof args.word === "string" ? args.word.trim().slice(0, 40) : "";
    if (!word) return { result: "empty_word: ask which single word to define." };
    try {
      const res = await authenticatedFetch("/api/look?action=define", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ word }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { result: "The dictionary is unavailable right now; tell the user that instead of guessing a meaning." };
      if (!data.summary) return { result: "No definition came back; say you could not find one rather than guessing." };
      return { result: data.summary };
    } catch {
      return { result: "The dictionary lookup failed; say so rather than guessing a meaning." };
    }
  }

  if (name === "related_words") {
    const word = typeof args.word === "string" ? args.word.trim().slice(0, 120) : "";
    if (!word) return { result: "empty_word: ask which word or phrase to find related words for." };
    try {
      const res = await authenticatedFetch("/api/look?action=related", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ word }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { result: "The related-words service is unavailable right now; tell the user that instead of inventing a list." };
      if (!data.summary) return { result: "No related words came back; say you could not find any rather than inventing some." };
      return { result: data.summary };
    } catch {
      return { result: "The related-words lookup failed; say so rather than inventing a list." };
    }
  }

  if (name === "wiki_lookup") {
    const query = typeof args.query === "string" ? args.query.trim().slice(0, 120) : "";
    if (!query) return { result: "empty_query: ask which topic or name to look up." };
    try {
      const res = await authenticatedFetch("/api/look?action=wiki", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { result: "Wikipedia is unavailable right now; tell the user that instead of guessing." };
      if (!data.summary) return { result: "No summary came back; say you could not find one rather than guessing." };
      return { result: data.summary };
    } catch {
      return { result: "The Wikipedia lookup failed; say so rather than guessing." };
    }
  }

  if (name === "calendar_agenda") {
    const when = typeof args.when === "string" ? args.when.trim().slice(0, 80) : "";
    try {
      const res = await authenticatedFetch("/api/calendar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ when }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.error === "calendar_not_configured") {
        return { result: "The calendar is not connected on the server; tell the user that instead of guessing at their schedule." };
      }
      if (!res.ok) return { result: "The calendar is unavailable right now; tell the user that instead of guessing." };
      if (!data.summary) return { result: "Nothing came back from the calendar; say you couldn't read it rather than guessing." };
      return { result: data.summary };
    } catch {
      return { result: "The calendar lookup failed; say so rather than guessing at their schedule." };
    }
  }

  if (name === "find_places") {
    const query = typeof args.query === "string" ? args.query.trim().slice(0, 120) : "";
    const location = typeof args.location === "string" ? args.location.trim().slice(0, 80) : "";
    if (!query) return { result: "empty_query: ask what to look for, for example coffee shops." };
    if (!location) return { result: "no_location: ask which city or town to search in, then call again with that location." };
    try {
      const res = await authenticatedFetch("/api/places", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, location }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.error === "places_not_configured") {
        return { result: "Nearby place search is not connected on the server; tell the user that instead of listing businesses." };
      }
      if (!res.ok) return { result: "The places search is unavailable right now; tell the user that instead of listing businesses from memory." };
      if (!data.summary) return { result: "No results came back; say you couldn't find any rather than inventing a business." };
      return { result: data.summary };
    } catch {
      return { result: "The places search failed; say so rather than inventing a business." };
    }
  }

  if (name === "call_contact") {
    const contact = validateCallContact(args.contact);
    if (!contact) return { result: "invalid_contact" };
    const item = { name: "call_contact", args: contact, liveBatch: batch };
    // Resolve before showing the card, so a missing number is answered out loud
    // instead of appearing as a card the user cannot confirm.
    await resolveContactNumber(item);
    if (!item.tel) return { result: item.error || "No number is saved for that contact." };
    pendingItem = item;
    editingDraft = false;
    renderDraftCard();
    return { result: `Shown to the user: call ${contact.contact}. Wait for their answer; do not say the call started.` };
  }

  if (name === "draft_email") {
    const draft = validateDraftEmail(args);
    if (!draft) return { result: "invalid_draft" };
    pendingItem = { name: "draft_email", args: draft, liveBatch: batch };
    editingDraft = false;
    renderDraftCard();
    announceStatus("Draft ready. Confirm to send.");
    return { result: "The draft is on screen and waiting for the user's answer. Do not say it was sent." };
  }

  if (name === "pc_action") {
    if (!pcControlEnabledInput.checked) return { result: "PC control is off; ask the user to enable it in Settings." };
    if (!pcCapabilities) return { result: "The PC helper is unreachable; ask the user to start it." };
    const action = validatePcAction(args);
    if (!action) return { result: "That action is not available on this PC." };
    pendingItem = { name: "pc_action", args: action, liveBatch: batch };
    editingDraft = false;
    renderDraftCard();
    return { result: "Shown to the user for confirmation. Do not say it happened." };
  }

  if (name === "calendar_create") {
    const event = validateCalendarCreate(args);
    if (!event) return { result: "invalid_event: ask for a title and the day, and both times if it is not all day." };
    pendingItem = { name: "calendar_create", args: event, liveBatch: batch };
    editingDraft = false;
    renderDraftCard();
    return { result: "The event is on screen for the user to confirm. Do not say it was added." };
  }

  if (name === "calendar_delete") {
    const target = validateCalendarDelete(args);
    if (!target) return { result: "invalid_event: ask which event to delete." };
    const item = { name: "calendar_delete", args: target, liveBatch: batch };
    pendingItem = item;
    editingDraft = false;
    renderDraftCard();
    // Resolve the real event before the user can confirm, so a card that cannot act
    // says so out loud instead of failing after the yes.
    await resolveCalendarTarget(item);
    if (!item.event) return { result: item.error || "That event was not found; ask which one they mean." };
    return { result: `Shown to the user: delete ${item.event.title}. Wait for their answer; do not say it is deleted.` };
  }

  if (name === "set_timer") {
    const seconds = Number(args.seconds);
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3 * 60 * 60) return { result: "invalid_duration" };
    const label = typeof args.label === "string" ? args.label.trim().slice(0, 80) : "";
    startTimer({ seconds: Math.round(seconds), label });
    return { result: "Timer started." };
  }

  if (name === "confirm_pending") return resolvePendingByVoice(args.decision, batch);

  return { result: "unsupported" };
}

// Spoken confirmation. The model asks for a yes or no; this is where that answer
// becomes an action, with the same checks and the same two-step shutdown guard
// as the on-screen buttons.
async function resolvePendingByVoice(decision, batch) {
  if (!pendingItem) return { result: "nothing_pending" };
  // A card proposed in this same tool batch cannot be confirmed by this same tool
  // batch: the user has not been asked yet. This is what stops "open youtube"
  // from proposing and confirming in one breath.
  if (Number.isSafeInteger(batch) && pendingItem.liveBatch === batch) {
    return { result: "The card was just shown and the user has not answered. Ask them before calling this again." };
  }
  if (decision === "cancel") {
    cancelPendingItem(false, { announce: false });
    return { result: "cancelled" };
  }
  if (pendingItem.name === "call_contact") {
    if (!pendingItem.tel) return { result: "The number is still being looked up." };
    const contact = pendingItem.args.contact;
    dialPendingContact({ announce: false });
    return { result: `The dialer is opening on the user's phone for ${contact}. You are not on the call and cannot speak to them.` };
  }
  if (pendingItem.name === "draft_email") {
    if (editingDraft) return { result: "The user is still editing the draft; wait for them to save it." };
    const sent = await sendPendingDraft({ announce: false });
    return { result: sent ? "sent" : "could not be sent" };
  }
  if (pendingItem.name === "calendar_create") {
    const added = await confirmPendingCalendarCreate({ announce: false });
    return { result: added ? "added" : "could not be added" };
  }
  if (pendingItem.name === "calendar_delete") {
    if (!pendingItem.event) return { result: "The event has not been matched yet." };
    const deleted = await confirmPendingCalendarDelete({ announce: false });
    return { result: deleted ? "deleted" : "could not be deleted" };
  }
  if (pendingItem.name === "pc_action") {
    const needsSecondStep =
      PC_POWER_ACTIONS.includes(pendingItem.args.action) && !pendingItem.awaitingPowerConfirmation;
    if (needsSecondStep) {
      confirmPendingPcAction({ announce: false });
      const phrase = `confirm ${pendingItem.args.action}`;
      return { result: `Power action needs a second confirmation: ask the user to say "${phrase}".` };
    }
    const message = await runPendingPcAction({ announce: false });
    return { result: message || "The action could not be completed." };
  }
  return { result: "nothing_pending" };
}

if (liveToggle) {
  liveToggle.disabled = !LIVE_SUPPORTED;
  if (!LIVE_SUPPORTED) liveToggle.checked = false;
  liveStatusEl.textContent = liveStatusText();
  liveToggle.addEventListener("change", () => {
    store.set("aliceLiveVoice", String(liveToggle.checked));
    if (!liveToggle.checked) stopLiveVoice("Live voice off.");
    liveStatusEl.textContent = liveStatusText();
    updateModeUI();
  });
}
updateModeUI();

/* ---------- particle orb ---------- */
// A sphere of dots that breathes while idle, opens up while listening,
// tightens while thinking and swells while SPECTRA speaks.
const orbCanvas = $("#orb-canvas");
const orbCtx = orbCanvas && typeof orbCanvas.getContext === "function" ? orbCanvas.getContext("2d") : null;
const ORB_PRESETS = {
  idle: { spin: 0.11, radius: 0.47, jitter: 0.028, glow: 0.24, converge: 0 },
  listening: { spin: 0.18, radius: 0.5, jitter: 0.045, glow: 0.42, converge: 0 },
  thinking: { spin: 0.48, radius: 0.39, jitter: 0.04, glow: 0.34, converge: 0.42 },
  speaking: { spin: 0.22, radius: 0.52, jitter: 0.055, glow: 0.58, converge: 0 },
};
const FLUID_PRESETS = {
  idle: { speed: 0.008, swirl: 1, pulseAmp: 0.03, pulseFreq: 2, spread: 1, hueBase: 192, hueRange: 22 },
  listening: { speed: 0.012, swirl: 0.6, pulseAmp: 0.08, pulseFreq: 3.5, spread: 0.86, hueBase: 185, hueRange: 30 },
  thinking: { speed: 0.026, swirl: 2.6, pulseAmp: 0.04, pulseFreq: 6, spread: 0.95, hueBase: 196, hueRange: 35 },
  speaking: { speed: 0.018, swirl: 1.5, pulseAmp: 0.14, pulseFreq: 9, spread: 1.08, hueBase: 188, hueRange: 35 },
};

if (orbCanvas && orbCtx) {
  const compact = window.matchMedia && window.matchMedia("(max-width: 600px)").matches;
  const lowPower = navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 4;
  const COUNT = compact ? 1200 : lowPower ? 1400 : 1800;
  const GOLDEN = Math.PI * (3 - Math.sqrt(5));
  const particles = [];
  for (let index = 0; index < COUNT; index++) {
    const y = 1 - (index / (COUNT - 1)) * 2;
    const ring = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = GOLDEN * index;
    particles.push({
      x: Math.cos(theta) * ring,
      y,
      z: Math.sin(theta) * ring,
      phase: Math.random() * Math.PI * 2,
      speed: 0.55 + Math.random() * 0.9,
      spark: Math.random() > 0.93,
      warm: Math.random() < 0.2,
      radial: 0.28 + 0.72 * Math.cbrt(Math.random()),
    });
  }
  const FLUID_PARTICLE_COUNT = compact ? 800 : 1100;
  const fluidParticles = [];
  for (let index = 0; index < FLUID_PARTICLE_COUNT; index++) {
    fluidParticles.push({
      basePhi: Math.acos(1 - (2 * (index + 0.5)) / FLUID_PARTICLE_COUNT),
      baseTheta: Math.PI * (1 + Math.sqrt(5)) * index,
      shell: 0.55 + Math.random() * 0.45,
      phase: Math.random() * Math.PI * 2,
      size: 0.9 + Math.random() * 1.8,
      hueOffset: Math.random() - 0.5,
      warm: Math.random() < 0.18,
    });
  }

  const visual = { spin: 0.11, radius: 0.47, jitter: 0.028, glow: 0.24, converge: 0, audio: 0 };
  const fluidVisual = { speed: 0.008, swirl: 1, pulseAmp: 0.03, pulseFreq: 2, spread: 1, hueBase: 192, hueRange: 22 };
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let width = 0, height = 0, angle = 0, fluidTime = 0, lastFrame = 0, frameId = 0;
  const pointer = { x: -9999, y: -9999, active: false };

  function fluidField(x, y, z, time) {
    const n1 = Math.sin(x * 2.4 + time) * Math.cos(y * 2.4 - time * 0.8);
    const n2 = Math.sin(y * 2.7 + time * 1.1) * Math.cos(z * 2.2 + time * 0.7);
    const n3 = Math.sin(z * 2.5 - time * 0.9) * Math.cos(x * 2.3 + time);
    return {
      dx: (n2 - n3) * 0.14,
      dy: (n3 - n1) * 0.14,
      dz: (n1 - n2) * 0.14,
    };
  }

  function resizeOrb() {
    const rect = orbCanvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = Math.max(1, Math.round(rect.width));
    height = Math.max(1, Math.round(rect.height));
    orbCanvas.width = Math.round(width * dpr);
    orbCanvas.height = Math.round(height * dpr);
    orbCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawOrb(performance.now());
  }

  function drawOrb(now) {
    if (!width || !height) return;
    const cx = width / 2;
    const cy = height / 2;
    const base = Math.min(width, height) / 2;

    if (orbFace === "fluid") {
      orbCtx.globalCompositeOperation = "destination-out";
      orbCtx.fillStyle = "rgba(0, 0, 0, 0.28)";
      orbCtx.fillRect(0, 0, width, height);
      orbCtx.globalCompositeOperation = "lighter";
      drawFluidOrb(cx, cy, base);
      orbCtx.globalCompositeOperation = "source-over";
      return;
    }

    orbCtx.clearRect(0, 0, width, height);
    orbCtx.globalCompositeOperation = "lighter";
    const pulse = 0.9 + 0.1 * Math.sin(now * 0.0012) + visual.audio * 0.15;
    const glowRadius = Math.max(1, base * (0.68 + visual.audio * 0.16) * pulse);
    const glow = orbCtx.createRadialGradient(cx, cy, 0, cx, cy, glowRadius);
    glow.addColorStop(0, `rgba(120, 240, 255, ${0.14 + visual.glow * 0.26 + visual.audio * 0.12})`);
    glow.addColorStop(0.42, `rgba(58, 196, 232, ${0.05 + visual.glow * 0.12 + visual.audio * 0.06})`);
    glow.addColorStop(1, "rgba(8, 34, 58, 0)");
    orbCtx.fillStyle = glow;
    orbCtx.beginPath();
    orbCtx.arc(cx, cy, glowRadius, 0, Math.PI * 2);
    orbCtx.fill();

    const tilt = 0.34;
    const cosTilt = Math.cos(tilt);
    const sinTilt = Math.sin(tilt);
    const radius = base * visual.radius * (1 - visual.converge * 0.1) * (1 + visual.audio * 0.12);
    const time = now * 0.001;

    for (const particle of particles) {
      const flow = Math.sin(time * 0.72 * particle.speed + particle.phase + particle.y * 3);
      const drift = Math.cos(time * 0.48 * particle.speed + particle.phase + particle.x * 4);
      const wobble = 1 + visual.jitter * flow + visual.audio * (0.11 + flow * 0.08);
      const spinAngle = angle * (0.55 + particle.speed * 0.5) + flow * 0.045;
      const cosA = Math.cos(spinAngle);
      const sinA = Math.sin(spinAngle);
      const x1 = particle.x * cosA + particle.z * sinA;
      const z1 = -particle.x * sinA + particle.z * cosA;
      const y2 = particle.y * cosTilt - z1 * sinTilt;
      const z2 = particle.y * sinTilt + z1 * cosTilt;
      const depth = (z2 + 1) / 2;
      const scale = radius * particle.radial * wobble;
      const flowStrength = visual.jitter + visual.audio * 0.12;
      const flowX = flow * flowStrength * 0.8;
      const flowY = drift * flowStrength * 0.8;

      const px = cx + (x1 + flowX) * scale;
      const py = cy + (y2 + flowY) * scale * 0.97;
      const alpha = Math.min(0.98, 0.1 + depth * 0.46 + visual.glow * 0.2 + visual.audio * 0.12);
      const dotScale = Math.max(0.9, base / 180);
      const size = (0.72 + depth * 1.8 + visual.glow * 0.4 + visual.audio * 0.72) * dotScale;

      // Gold is the warm accent: a warm dot brightens towards yellow at the
      // strongest part of its flow, so the yellow moves with the sphere.
      const warmth = particle.warm ? Math.min(1, 0.55 + flow * 0.35) : 0;
      const hue = particle.warm ? 50 - (1 - warmth) * 8 : 192 + depth * 10;
      const light = 62 + depth * 12 + warmth * 10;
      orbCtx.fillStyle = particle.spark
        ? `hsla(196, 100%, 97%, ${Math.min(0.98, alpha + 0.28)})`
        : `hsla(${hue}, ${particle.warm ? 96 : 95}%, ${Math.min(92, light)}%, ${alpha})`;
      orbCtx.beginPath();
      orbCtx.arc(px, py, size * 0.5, 0, Math.PI * 2);
      orbCtx.fill();
    }

    orbCtx.globalCompositeOperation = "source-over";
  }

  function drawFluidOrb(cx, cy, base) {
    const speakingWave = orb.dataset.state === "speaking"
      ? (Math.sin(fluidTime * 14) * 0.5 + Math.sin(fluidTime * 23) * 0.5) * fluidVisual.pulseAmp
      : Math.sin(fluidTime * fluidVisual.pulseFreq) * fluidVisual.pulseAmp;
    const audio = orb.dataset.state === "speaking" ? orbOutputLevel : orb.dataset.state === "listening" ? orbInputLevel : 0;
    const radius = base * 0.56 * (fluidVisual.spread + speakingWave + audio * 0.14);

    const core = orbCtx.createRadialGradient(cx, cy, 0, cx, cy, radius * 1.15);
    core.addColorStop(0, `hsla(${fluidVisual.hueBase}, 95%, 60%, 0.14)`);
    core.addColorStop(0.55, `hsla(${fluidVisual.hueBase + 15}, 90%, 45%, 0.05)`);
    core.addColorStop(1, "rgba(3, 7, 18, 0)");
    orbCtx.fillStyle = core;
    orbCtx.beginPath();
    orbCtx.arc(cx, cy, radius * 1.15, 0, Math.PI * 2);
    orbCtx.fill();

    const rotY = fluidTime * 0.65 * fluidVisual.swirl;
    const rotX = Math.sin(fluidTime * 0.4) * 0.35;
    const cosY = Math.cos(rotY), sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX), sinX = Math.sin(rotX);
    const fov = 2.6;

    for (let i = 0; i < fluidParticles.length; i++) {
      const p = fluidParticles[i];
      const ripple = Math.sin(p.basePhi * 5 + fluidTime * 3 + p.phase) * 0.05;
      const r = p.shell + ripple;

      let ux = r * Math.sin(p.basePhi) * Math.cos(p.baseTheta);
      let uy = r * Math.cos(p.basePhi);
      let uz = r * Math.sin(p.basePhi) * Math.sin(p.baseTheta);

      const flow = fluidField(ux, uy, uz, fluidTime * 2.2);
      ux += flow.dx;
      uy += flow.dy;
      uz += flow.dz;

      const x1 = ux * cosY - uz * sinY;
      const z1 = uz * cosY + ux * sinY;
      const y2 = uy * cosX - z1 * sinX;
      const z2 = z1 * cosX + uy * sinX;

      const depthScale = fov / (fov + z2);
      let px = cx + x1 * radius * depthScale;
      let py = cy + y2 * radius * depthScale;

      if (pointer.active) {
        const dx = px - pointer.x;
        const dy = py - pointer.y;
        const distance = Math.hypot(dx, dy);
        if (distance < 110 && distance > 0.1) {
          const force = (1 - distance / 110) * 22;
          px += (dx / distance) * force;
          py += (dy / distance) * force;
        }
      }

      const alpha = Math.max(0.08, Math.min(0.95, (1 - z2) * 0.55 + audio * 0.12));
      const size = Math.max(0.5, p.size * depthScale);

      // Movement adds yellow: the harder the field pushes a warm particle, the
      // more gold it turns. A cool particle stays in the cyan range.
      const motion = Math.min(1, (Math.abs(flow.dx) + Math.abs(flow.dy) + Math.abs(flow.dz)) * 4);
      const warmth = p.warm ? Math.min(1, 0.5 + motion * 0.5) : 0;
      const hue = p.warm ? 50 - (1 - warmth) * 8 : fluidVisual.hueBase + p.hueOffset * fluidVisual.hueRange + z2 * 15;
      const light = 62 + warmth * 10 + z2 * 6;

      orbCtx.fillStyle = `hsla(${hue}, 95%, ${Math.min(92, light)}%, ${alpha})`;
      orbCtx.beginPath();
      orbCtx.arc(px, py, size, 0, Math.PI * 2);
      orbCtx.fill();
    }
  }

  redrawOrb = () => drawOrb(performance.now());

  function orbFrame(now) {
    frameId = requestAnimationFrame(orbFrame);
    if (document.hidden) {
      lastFrame = now;
      return;
    }
    const delta = Math.min(64, now - (lastFrame || now));
    lastFrame = now;

    const preset = ORB_PRESETS[orb.dataset.state] || ORB_PRESETS.idle;
    const fluidPreset = FLUID_PRESETS[orb.dataset.state] || FLUID_PRESETS.idle;
    const blend = 1 - Math.pow(0.0015, delta / 1000);
    for (const key of ["spin", "radius", "jitter", "glow", "converge"]) {
      visual[key] += (preset[key] - visual[key]) * blend;
    }
    for (const key of Object.keys(fluidPreset)) {
      fluidVisual[key] += (fluidPreset[key] - fluidVisual[key]) * blend;
    }
    const audioTarget = orb.dataset.state === "speaking"
      ? orbOutputLevel
      : orb.dataset.state === "listening"
        ? orbInputLevel
        : 0;
    const audioBlend = 1 - Math.exp(-delta / (audioTarget > visual.audio ? 55 : 240));
    visual.audio += (audioTarget - visual.audio) * audioBlend;
    angle += ((visual.spin + visual.audio * 0.34) * delta) / 1000;
    fluidTime += fluidVisual.speed * delta / 16.67;
    drawOrb(now);
  }

  resizeOrb();
  if (typeof ResizeObserver === "function") new ResizeObserver(resizeOrb).observe(orbCanvas);
  else window.addEventListener("resize", resizeOrb);
  if (reduceMotion) drawOrb(performance.now());
  else frameId = requestAnimationFrame(orbFrame);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      cancelAnimationFrame(frameId);
      frameId = 0;
    } else if (!reduceMotion && !frameId) {
      lastFrame = 0;
      frameId = requestAnimationFrame(orbFrame);
    }
  });

  orbCanvas.addEventListener("click", () => orb.click());
  orbCanvas.addEventListener("pointermove", (event) => {
    const rect = orbCanvas.getBoundingClientRect();
    pointer.x = event.clientX - rect.left;
    pointer.y = event.clientY - rect.top;
    pointer.active = true;
  });
  orbCanvas.addEventListener("pointerleave", () => {
    pointer.active = false;
  });
}
