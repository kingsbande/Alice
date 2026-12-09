// Local business search through the Apify Google Maps Scraper, for the live voice
// tool and for anything that wants listings without a model in the middle.
//
// A run costs money per place, so the shared module caps the result count, cleans
// the query, and answers a repeat of the same search from a short-lived memory.
// The response is still no-store: the browser must not keep a stale listing.
const { checkAccess } = require("../lib/auth.js");
const {
  buildPlacesLocationMessage,
  buildPlacesMessage,
  buildPlacesSetupMessage,
  isPlacesConfigured,
  readRequest,
  searchPlaces,
  summarizePlacesForTool,
} = require("../lib/places.js");

module.exports = async (req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  if (!isPlacesConfigured()) {
    res.setHeader("Cache-Control", "no-store");
    return res.status(503).json({ error: "places_not_configured", message: "Nearby place search is not connected." });
  }

  const request = readRequest(req.body);
  if (!request) {
    return res.status(400).json({ error: "query", message: "Ask what to look for, for example coffee shops." });
  }

  res.setHeader("Cache-Control", "no-store");

  // Google Maps needs somewhere to look. Asking is cheaper and kinder than an
  // empty search, and it mirrors how the weather path handles a missing city.
  if (!request.location) {
    return res.status(200).json({
      needsLocation: true,
      query: request.query,
      location: "",
      places: [],
      summary: buildPlacesLocationMessage(request),
    });
  }

  let data = null;
  try {
    data = await searchPlaces({ query: request.query, location: request.location, limit: req.body?.limit });
  } catch {
    data = null;
  }

  if (!data) {
    return res.status(200).json({
      needsLocation: false,
      query: request.query,
      location: request.location,
      places: [],
      summary: summarizePlacesForTool(null),
      prompt: buildPlacesMessage({ kind: "places", ...request }, null),
    });
  }

  return res.status(200).json({
    needsLocation: false,
    query: request.query,
    location: request.location,
    search: data.search,
    places: data.places,
    summary: summarizePlacesForTool(data),
    prompt: buildPlacesMessage({ kind: "places", ...request }, data),
  });
};

module.exports.readRequest = readRequest;
module.exports.setupMessage = buildPlacesSetupMessage;
module.exports.isPlacesConfigured = isPlacesConfigured;
