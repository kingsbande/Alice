const MAX_OPEN_URL_LENGTH = 2048;

function normalizeHttpUrl(value) {
  if (typeof value !== "string") return null;
  const input = value.trim();
  if (!input || input.length > MAX_OPEN_URL_LENGTH || /\s/.test(input)) return null;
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

module.exports = { normalizeHttpUrl };
