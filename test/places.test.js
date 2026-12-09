const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildActorInput,
  buildPlacesMessage,
  buildPlacesSetupMessage,
  detectPlacesRequest,
  normalizePlace,
  parsePlaceQuery,
  searchPlaces,
  summarizePlacesForTool,
} = require("../lib/places.js");
const placesRoute = require("../api/places.js");

test("a search phrase is split into what to look for and where", () => {
  assert.deepEqual(parsePlaceQuery("find me coffee shops near me in Blantyre"), {
    query: "coffee shops",
    location: "Blantyre",
  });
  assert.deepEqual(parsePlaceQuery("restaurants in Lilongwe"), {
    query: "restaurants",
    location: "Lilongwe",
  });
  assert.deepEqual(parsePlaceQuery("where can I buy hardware nearby"), {
    query: "hardware",
    location: "",
  });
  assert.deepEqual(parsePlaceQuery("pharmacy near me", "Zomba"), {
    query: "pharmacy",
    location: "Zomba",
  });

  // Nothing usable in, nothing out.
  assert.equal(parsePlaceQuery(""), null);
  assert.equal(parsePlaceQuery("<script>"), null);
});

test("only a real local search reaches the paid scraper", () => {
  const request = detectPlacesRequest("find coffee shops near me in Blantyre");
  assert.equal(request.kind, "places");
  assert.equal(request.query, "coffee shops");
  assert.equal(request.location, "Blantyre");

  assert.equal(detectPlacesRequest("restaurants near me").kind, "places");
  assert.equal(detectPlacesRequest("where can I find a pharmacy").kind, "places");

  for (const input of [
    "what does grace mean",
    "who is the president of Kenya",
    "read Psalm 23",
    "what's on my calendar tomorrow",
    "how do I cook rice",
    "tell me a joke",
  ]) {
    assert.equal(detectPlacesRequest(input), null, input);
  }
});

test("the actor input is one small, cleaned search", () => {
  assert.deepEqual(buildActorInput({ query: "coffee shops", location: "Blantyre", limit: 5 }), {
    searchStringsArray: ["coffee shops in Blantyre"],
    maxCrawledPlacesPerSearch: 5,
    language: "en",
    skipClosedPlaces: false,
  });
  assert.deepEqual(buildActorInput({ query: "pharmacy", location: "", limit: 99 }).searchStringsArray, ["pharmacy"]);
  assert.equal(buildActorInput({ query: "cafe", location: "", limit: 99 }).maxCrawledPlacesPerSearch, 10);
  assert.equal(buildActorInput({ query: "cafe", location: "", limit: 0 }).maxCrawledPlacesPerSearch, 1);
});

test("a result is normalized and a blank one is dropped", () => {
  const place = normalizePlace({
    title: "  Bonanza  Coffee ",
    address: "Oderberger Str. 35",
    categoryName: "Coffee shop",
    totalScore: 4.53,
    reviewsCount: "1320",
    phone: "+49 30 123",
    website: "bonanzacoffee.de",
    openingHours: [{ day: new Date().toLocaleDateString("en-US", { weekday: "long" }), hours: "8 am - 6 pm" }],
  }, "Africa/Blantyre");

  assert.equal(place.title, "Bonanza Coffee");
  assert.equal(place.rating, 4.5);
  assert.equal(place.reviews, 1320);
  assert.equal(place.category, "Coffee shop");
  assert.equal(place.hours, "8 am - 6 pm");
  assert.equal(normalizePlace({ address: "nowhere" }, "Africa/Blantyre").title, "");
});

test("the chat and spoken blocks quote the listing and forbid invention", () => {
  const request = { kind: "places", query: "coffee shops", location: "Blantyre" };
  const data = {
    search: "coffee shops in Blantyre",
    places: [{
      title: "Bonanza Coffee",
      address: "Oderberger Str. 35",
      category: "Coffee shop",
      rating: 4.5,
      reviews: 1319,
      phone: "+49 30 123",
      website: "",
      hours: "8 am - 6 pm",
    }],
  };

  const block = buildPlacesMessage(request, data);
  assert.match(block, /Bonanza Coffee/);
  assert.match(block, /4\.5 out of 5 from 1319 reviews/);
  assert.match(block, /Oderberger Str\. 35/);
  assert.match(block, /Never invent a business/i);

  assert.match(buildPlacesMessage(request, null), /couldn't search it/i);
  assert.match(buildPlacesMessage(request, { search: "x", places: [] }), /found nothing/i);
  assert.match(buildPlacesSetupMessage(), /APIFY_API_KEY/);

  const spoken = summarizePlacesForTool(data);
  assert.match(spoken, /Google Maps results for "coffee shops in Blantyre": Bonanza Coffee, 4\.5 out of 5/);
  assert.match(summarizePlacesForTool({ search: "x", places: [] }), /found nothing/i);
  assert.match(summarizePlacesForTool(null), /search failed/i);
});

test("the endpoint reads a query and asks for a location rather than guessing", () => {
  assert.deepEqual(placesRoute.readRequest({ query: "coffee shops", location: "Blantyre" }), {
    query: "coffee shops",
    location: "Blantyre",
  });
  assert.deepEqual(placesRoute.readRequest({ q: "restaurants in Lilongwe" }), {
    query: "restaurants",
    location: "Lilongwe",
  });
  assert.equal(placesRoute.readRequest({}), null);
  assert.equal(placesRoute.readRequest({ query: "<b>" }), null);
});

test("searching without a key answers null instead of throwing", async () => {
  const previous = process.env.APIFY_API_KEY;
  delete process.env.APIFY_API_KEY;
  try {
    assert.equal(await searchPlaces({ query: "coffee shops", location: "Blantyre" }), null);
  } finally {
    if (previous === undefined) delete process.env.APIFY_API_KEY;
    else process.env.APIFY_API_KEY = previous;
  }
});
