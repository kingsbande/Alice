#!/usr/bin/env node
// One-time helper: turns a Google OAuth consent into the refresh token SPECTRA needs.
//
// An API key cannot read or write a private calendar, so the calendar uses OAuth. The
// consent has to be granted once by a person in a browser; this script does that and
// hands back the long-lived refresh token, which the server then exchanges for a
// short-lived access token on every request.
//
// Run it locally:
//   node scripts/google-calendar-token.js
//   node scripts/google-calendar-token.js --write   (also saves it to .env here)
//
// Before running it, in Google Cloud Console:
//   1. Enable the Google Calendar API.
//   2. Create an OAuth client of type "Desktop app" (loopback redirects are allowed
//      for that type without registering an exact URI).
//   3. Put the client id and secret in .env (or answer the prompts below).
//   4. If your Google account is not a test user on an unverified app, add it under
//      OAuth consent screen -> Test users.
//
// The refresh token is a password for that calendar. Never commit it; .env is ignored.

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { URL, URLSearchParams } = require("node:url");

// Read and write, because SPECTRA can add and delete events as well as read them.
const SCOPE = "https://www.googleapis.com/auth/calendar";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const HOST = "127.0.0.1";
const PORT = Number(process.env.GOOGLE_CALENDAR_TOKEN_PORT) || 53682;
const REDIRECT_URI = `http://${HOST}:${PORT}/`;
const ROOT = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");
const writeToEnv = process.argv.includes("--write");

function envValue(name) {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function loadEnvFile() {
  // Only fills in what is not already in the environment, so an explicit
  // `GOOGLE_CALENDAR_CLIENT_ID=... node scripts/...` still wins.
  if (!fs.existsSync(ENV_PATH)) return;
  for (const line of fs.readFileSync(ENV_PATH, "utf8").split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    const [, name, raw] = match;
    if (process.env[name]) continue;
    process.env[name] = raw.replace(/^["']|["']$/g, "");
  }
}

async function ask(rl, label) {
  const answer = await rl.question(label);
  return answer.trim();
}

function saveRefreshToken(token) {
  const line = `GOOGLE_CALENDAR_REFRESH_TOKEN=${token}`;
  const current = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "";
  const pattern = /^GOOGLE_CALENDAR_REFRESH_TOKEN=.*$/m;
  const next = pattern.test(current)
    ? current.replace(pattern, line)
    : `${current}${current && !current.endsWith("\n") ? "\n" : ""}${line}\n`;
  fs.writeFileSync(ENV_PATH, next, { mode: 0o600 });
  console.log(`\nSaved to ${ENV_PATH} (that file is git-ignored).`);
}

async function exchange(code, clientId, clientSecret) {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: REDIRECT_URI,
    grant_type: "authorization_code",
  });
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = data.error_description || data.error || `HTTP ${response.status}`;
    throw new Error(`Google refused the code: ${reason}`);
  }
  if (!data.refresh_token) {
    throw new Error(
      "Google returned no refresh token. Revoke the app's access at " +
        "https://myaccount.google.com/permissions and run this again, so a new " +
        "refresh token is issued.",
    );
  }
  return data.refresh_token;
}

const USAGE = `
Usage: node scripts/google-calendar-token.js [--write] [--help]

  --write   also save GOOGLE_CALENDAR_REFRESH_TOKEN into .env
  --help    show this message

Reads GOOGLE_CALENDAR_CLIENT_ID and GOOGLE_CALENDAR_CLIENT_SECRET from the
environment or .env, or asks for them in a terminal.
`;

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(USAGE.trim());
    return;
  }

  loadEnvFile();

  const clientIdFromEnv = envValue("GOOGLE_CALENDAR_CLIENT_ID");
  const clientSecretFromEnv = envValue("GOOGLE_CALENDAR_CLIENT_SECRET");
  // Prompts need a terminal; without one the script would appear to hang.
  if ((!clientIdFromEnv || !clientSecretFromEnv) && !process.stdin.isTTY) {
    throw new Error(
      "No client id/secret found and no terminal to ask in. Set GOOGLE_CALENDAR_CLIENT_ID " +
        "and GOOGLE_CALENDAR_CLIENT_SECRET in .env, then run this in a terminal.",
    );
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let clientId = envValue("GOOGLE_CALENDAR_CLIENT_ID");
  let clientSecret = envValue("GOOGLE_CALENDAR_CLIENT_SECRET");
  try {
    if (!clientId) clientId = await ask(rl, "Google OAuth client id: ");
    if (!clientSecret) clientSecret = await ask(rl, "Google OAuth client secret: ");
  } finally {
    rl.close();
  }
  if (!clientId || !clientSecret) {
    console.error("A client id and client secret are both needed.");
    process.exitCode = 1;
    return;
  }

  const authUrl = new URL(AUTH_URL);
  authUrl.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPE,
    // offline plus consent is what actually returns a refresh token every time.
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
  });

  console.log("\nOpen this address in a browser signed in to the calendar's Google account:\n");
  console.log(`  ${authUrl.toString()}\n`);
  console.log(`Waiting for Google to redirect back to ${REDIRECT_URI} …`);
  console.log("Press Ctrl+C to stop.\n");

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, REDIRECT_URI);
      if (!url.pathname.startsWith("/")) return;
      const error = url.searchParams.get("error");
      const value = url.searchParams.get("code");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(error
        ? `Google returned an error: ${error}. You can close this tab.`
        : "SPECTRA has the code now. You can close this tab.");
      server.close();
      if (error) reject(new Error(`Consent was refused: ${error}`));
      else if (!value) reject(new Error("No code came back from Google."));
      else resolve(value);
    });
    server.on("error", (error) => {
      reject(new Error(
        error.code === "EADDRINUSE"
          ? `Port ${PORT} is already in use. Stop that program, or set GOOGLE_CALENDAR_TOKEN_PORT to another port and register it as a redirect URI.`
          : error.message,
      ));
    });
    server.listen(PORT, HOST);
  });

  const refreshToken = await exchange(code, clientId, clientSecret);

  console.log("\nRefresh token obtained. Add these to your environment (Vercel: Project → Settings → Environment Variables):\n");
  console.log(`GOOGLE_CALENDAR_CLIENT_ID=${clientId}`);
  console.log(`GOOGLE_CALENDAR_CLIENT_SECRET=${clientSecret}`);
  console.log(`GOOGLE_CALENDAR_REFRESH_TOKEN=${refreshToken}`);
  console.log("\nKeep GOOGLE_CALENDAR_ID empty for the main calendar, or set it to another calendar's id.");

  if (writeToEnv) saveRefreshToken(refreshToken);
  else console.log("Re-run with --write to save the refresh token into .env automatically.");
}

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});
