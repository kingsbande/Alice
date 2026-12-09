// Local business search through the Apify Google Maps Scraper
// (compass/crawler-google-places), shared by the chat pipeline and the live tool.
//
// The actor runs synchronously and its dataset comes back in the same response, so
// there is no run to poll. A run costs money per place, which shapes everything
// here: the result count is small, the search string is cleaned before it is sent,
// a repeat of the same search inside ten minutes is answered from memory, and the
// whole call gives up well before the function's own limit.
//
// Nothing is trusted: the query is rebuilt from the user's words and every result
// is normalized and capped, so the model quotes what came back or says nothing.

const APIFY_RUN_URL = "https://api.apify.com/v2/acts/compass~crawler-google-places/run-sync-get-dataset-items";
// The route allows 60s in vercel.json. The actor is asked to finish in 40s and the
// request is abandoned at 50s, so a slow run comes back as an honest failure with
// time to write the response instead of being killed by the platform at the limit.
const ACTOR_TIMEOUT_SECONDS = 40;
const TIMEOUT_MS = 50000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 40;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const MAX_QUERY_LENGTH = 120;
const MAX_LOCATION_LENGTH = 80;
const MAX_LISTED = 5;

const cache = new Map();

function env(name) {
  const value = process.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function apiKey() {
  return env("APIFY_API_KEY") || env("APIFY_API_TOKEN");
}

function isPlacesConfigured() {
  return Boolean(apiKey());
}

function defaultLocation() {
  return env("PLACES_DEFAULT_LOCATION");
}

/* ---------- cleaning ---------- */

// One phrase of ordinary words. Apostrophes and dashes survive; markup, slashes
// and control characters do not.
function cleanPhrase(value, maxLength) {
  if (typeof value !== "string") return "";
  const text = value
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, "")
    .replace(/[?!.,;:]+$/, "")
    .trim();
  if (text.length < 2 || text.length > maxLength) return "";
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M}'’&.,\- ]*$/u.test(text)) return "";
  return text;
}

const SEARCH_LEAD = /^(?:(?:please|hey|spectra)[\s,]+)*(?:(?:can|could|would)\s+you\s+)?(?:(?:please|kindly)\s+)?(?:find|search(?:\s+for)?|look\s+for|look\s+up|show\s+me|recommend|suggest|where\s+(?:can|do|should)\s+i)\s+(?:me\s+)?(?:some\s+|any\s+|the\s+|a\s+|an\s+)?/i;
const BUY_LEAD = /^(?:buy|get|grab|rent|hire|need)\s+/i;
// "near me" says where the user is, not which place they mean, so it is removed
// before a real place name is read out of the sentence.
const PROXIMITY = /\s+\b(?:near\s+me|nearby|around\s+here|around\s+me|close\s+by|in\s+my\s+area)\b/gi;

// "Find me coffee shops near me in Blantyre" becomes { query: "coffee shops", location: "Blantyre" }.
function parsePlaceQuery(message, fallbackLocation = "") {
  if (typeof message !== "string") return null;
  const text = message.replace(/\s+/g, " ").trim();
  if (!text) return null;

  const withoutProximity = text.replace(PROXIMITY, "").replace(/\s+/g, " ").trim();

  let location = "";
  const inMatch = /\s+(?:in|near|around|at)\s+([\p{L}][\p{L}\p{M}'’.\- ]{1,60})\s*[?.!]*$/u.exec(withoutProximity);
  if (inMatch) {
    const candidate = cleanPhrase(inMatch[1], MAX_LOCATION_LENGTH);
    if (candidate && !/^(?:me|here|my area|town|the area)$/i.test(candidate)) location = candidate;
  }

  let query = withoutProximity
    .replace(/[\s,]+(?:please|thanks|for me)\s*[?.!]*$/i, "")
    .replace(SEARCH_LEAD, "")
    .replace(BUY_LEAD, "");
  if (location) {
    const escaped = location.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    query = query.replace(new RegExp(`\\s+(?:in|near|around|at)\\s+${escaped}\\s*[?.!]*$`, "i"), "");
  }
  query = query.trim();

  const cleanedQuery = cleanPhrase(query, MAX_QUERY_LENGTH);
  if (!cleanedQuery) return null;
  return { query: cleanedQuery, location: location || fallbackLocation || "" };
}

const PLACE_NOUN = /\b(?:restaurants?|caf[eé]s?|coffee|shops?|stores?|supermarkets?|pharmac(?:y|ies)|chemists?|hospitals?|clinics?|dentists?|doctors?|banks?|atms?|bureaux?|hotels?|guest\s?houses?|lodges?|inns?|petrol|fuel|garages?|mechanics?|pubs?|bars?|gyms?|fitness|salons?|barbers?|baker(?:y|ies)|butchers?|markets?|hardware|laundry|lawyers?|attorneys?|plumbers?|electricians?|bookshops?|bookstores?|stationers?|librar(?:y|ies)|schools?|colleges?|universit(?:y|ies)|churches?|mosques?)\b/i;
const NEARBY_CUE = /\b(?:near\s+me|nearby|around\s+here|around\s+me|close\s+by|in\s+my\s+area|nearest)\b/i;
const SEARCH_CUE = /\b(?:find|search|look(?:ing)?\s+for|where\s+(?:can|do|should)\s+i|recommend|suggest|good|best|cheap(?:est)?|any)\b/i;
const PLACE_CUE = PLACE_NOUN;

/**
 * Recognises a search for businesses on the map. Two ways in: an explicit "near me"
 * with something to look for, or a find/search verb plus a kind of place. Anything
 * vaguer is left to a normal answer.
 */
function detectPlacesRequest(message) {
  if (typeof message !== "string" || !message.trim()) return null;
  if (!PLACE_NOUN.test(message)) return null;
  if (!NEARBY_CUE.test(message) && !(SEARCH_CUE.test(message) && PLACE_CUE.test(message))) return null;

  const parsed = parsePlaceQuery(message, defaultLocation());
  if (!parsed) return null;
  return { kind: "places", ...parsed };
}

/* ---------- provider ---------- */

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  cache.delete(key);
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  if (cache.size > CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

function clampLimit(value) {
  const number = Number(value);
  if (!Number.isInteger(number)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, number));
}

// The actor's own input, kept in one place so the paid call is always the same
// small one. "searchStringsArray" wants what you would type into Google Maps.
function buildActorInput({ query, location, limit }) {
  const search = location ? `${query} in ${location}` : query;
  return {
    searchStringsArray: [search],
    maxCrawledPlacesPerSearch: clampLimit(limit),
    language: "en",
    skipClosedPlaces: false,
  };
}

function normalizePlace(item, zone) {
  const rating = Number(item?.totalScore);
  const reviews = Number(item?.reviewsCount);
  const hours = Array.isArray(item?.openingHours) ? item.openingHours : [];
  const today = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long" }).format(new Date()).toLowerCase();
  const todayHours = hours.find((entry) => String(entry?.day || "").toLowerCase() === today);

  return {
    title: String(item?.title || "").replace(/\s+/g, " ").trim().slice(0, 120),
    address: String(item?.address || "").replace(/\s+/g, " ").trim().slice(0, 160),
    category: String(item?.categoryName || "").replace(/\s+/g, " ").trim().slice(0, 60),
    rating: Number.isFinite(rating) ? Math.round(rating * 10) / 10 : null,
    reviews: Number.isFinite(reviews) ? Math.round(reviews) : null,
    phone: String(item?.phone || "").replace(/\s+/g, " ").trim().slice(0, 40),
    website: String(item?.website || "").trim().slice(0, 200),
    hours: String(todayHours?.hours || "").trim().slice(0, 60),
  };
}

/**
 * Runs the scraper once and returns { places, search }. Null means the search could
 * not be made: no key, a rejected token, a timeout or an actor failure. An empty
 * array is a real answer (nothing was found), which is why the two are distinct.
 */
async function searchPlaces({ query, location, limit } = {}) {
  const token = apiKey();
  const cleanedQuery = cleanPhrase(query, MAX_QUERY_LENGTH);
  if (!token || !cleanedQuery) return null;

  const cleanedLocation = cleanPhrase(location, MAX_LOCATION_LENGTH) || defaultLocation();
  const count = clampLimit(limit);
  const cacheKey = `${cleanedQuery.toLowerCase()}|${cleanedLocation.toLowerCase()}|${count}`;

  const cached = getCached(cacheKey);
  if (cached) return cached;

  const input = buildActorInput({ query: cleanedQuery, location: cleanedLocation, limit: count });
  const url = new URL(APIFY_RUN_URL);
  url.searchParams.set("token", token);
  url.searchParams.set("maxItems", String(count));
  url.searchParams.set("timeout", String(ACTOR_TIMEOUT_SECONDS));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal: controller.signal,
    });
    if (!response.ok) {
      // Status only: the actor's message can echo the key back in a URL.
      console.warn(`[alice places] actor request failed status=${response.status}`);
      return null;
    }
    const items = await response.json();
    if (!Array.isArray(items)) {
      console.warn("[alice places] actor returned an unexpected body");
      return null;
    }

    const places = items
      .map((item) => normalizePlace(item, env("PLACES_TIME_ZONE") || "Africa/Blantyre"))
      .filter((place) => place.title);
    const result = { places, search: input.searchStringsArray[0] };
    setCached(cacheKey, result);
    return result;
  } catch (error) {
    const reason = error.name === "AbortError" ? "timeout" : "network error";
    console.warn(`[alice places] actor request failed: ${reason}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- prompts ---------- */

function placeLines(places) {
  return places
    .slice(0, MAX_LISTED)
    .map((place, index) => {
      const facts = [];
      if (place.category) facts.push(place.category);
      if (place.rating !== null) {
        facts.push(`${place.rating} out of 5${place.reviews ? ` from ${place.reviews} reviews` : ""}`);
      }
      if (place.address) facts.push(place.address);
      if (place.phone) facts.push(`phone ${place.phone}`);
      if (place.hours) facts.push(`today ${place.hours}`);
      return `${index + 1}. ${place.title}${facts.length ? ` — ${facts.join("; ")}` : ""}`;
    })
    .join("\n");
}

// Injected into the chat prompt: the listings are quoted, so the model cannot
// invent a business, a rating or an address.
function buildPlacesMessage(request, data) {
  if (!request || request.kind !== "places") return "";

  if (!data) {
    return `The user asked for ${request.query}${request.location ? ` in ${request.location}` : ""}, but the places search failed. Say you couldn't search it rather than listing businesses from memory.`;
  }
  if (!data.places.length) {
    return `A Google Maps search for "${data.search}" returned no businesses. Say you found nothing, and do not invent a listing.`;
  }
  return (
    `Businesses found on Google Maps for "${data.search}", from the Apify Google Maps Scraper:\n` +
    `${placeLines(data.places)}\n` +
    "Offer the ones that fit, keeping each name, rating and address as written. Never invent a business, a phone number, a rating or an address that is not listed here."
  ).slice(0, 2000);
}

function buildPlacesLocationMessage(request) {
  const query = request && request.query ? request.query : "places";
  return (
    `The user asked for ${query} near them, but no location was given and none is configured. ` +
    "Ask which city or town to search in, then call the tool again with that location. Do not guess an address."
  );
}

function buildPlacesSetupMessage() {
  return (
    "The user asked for a local business search, but APIFY_API_KEY is not set on the server. " +
    "Say nearby place search isn't connected yet, and that an Apify API key is needed. Do not invent businesses."
  );
}

// A live tool response is spoken from, so it stays short and plainly punctuated.
function summarizePlacesForTool(data) {
  if (!data) {
    return "The places search failed. Tell the user you couldn't search this time rather than listing businesses from memory.";
  }
  if (!data.places.length) {
    return `No businesses came back for "${data.search}". Say you found nothing, and do not invent a listing.`;
  }
  const spoken = data.places
    .slice(0, MAX_LISTED)
    .map((place) => {
      const rating = place.rating !== null ? `, ${place.rating} out of 5` : "";
      return `${place.title}${rating}${place.address ? `, ${place.address}` : ""}`;
    })
    .join("; ");
  return (
    `Google Maps results for "${data.search}": ${spoken}. ` +
    "Read the ones that fit, keeping names and addresses as written, and never invent a business or a detail that is not listed."
  ).slice(0, 1600);
}

/** Accepts { query, location } and, because a model may send another field, { q }. */
function readRequest(body) {
  for (const candidate of [body?.query, body?.q, body?.search]) {
    if (typeof candidate !== "string") continue;
    if (candidate.trim().length > MAX_QUERY_LENGTH * 2) continue;
    const parsed = parsePlaceQuery(candidate, "");
    if (parsed) {
      const location = typeof body?.location === "string"
        ? cleanPhrase(body.location, MAX_LOCATION_LENGTH)
        : parsed.location;
      return { query: parsed.query, location: location || defaultLocation() };
    }
  }
  return null;
}

module.exports = {
  ACTOR_TIMEOUT_SECONDS,
  TIMEOUT_MS,
  buildActorInput,
  buildPlacesLocationMessage,
  buildPlacesMessage,
  buildPlacesSetupMessage,
  detectPlacesRequest,
  isPlacesConfigured,
  normalizePlace,
  parsePlaceQuery,
  readRequest,
  searchPlaces,
  summarizePlacesForTool,
};
