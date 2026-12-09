const test = require("node:test");
const assert = require("node:assert/strict");

process.env.ALICE_ACCESS_CODE = "test-code";
process.env.PHONE_CONTACTS_JSON = JSON.stringify({
  "mr banda": "+265 999 123 456",
  "hope": "0999 000 111",
  "bad number": "123",
  "bad 555 name": "+265999888777",
});

const { selectTools, validateCallContact } = require("../lib/tools.js");
const handler = require("../api/call-contact.js");

function call(body, headers = { "x-alice-key": "test-code" }) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key] = value; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload, headers: this.headers }); return this; },
    };
    Promise.resolve(handler({ method: "POST", headers, body }, res));
  });
}

test("call_contact is only offered for call-shaped messages, and names only", () => {
  const offered = selectTools({
    message: "please call mr banda",
    hasPcCapabilities: false,
    capabilities: { apps: [], folders: [], sites: [], controls: [] },
  });
  assert.ok(offered.some((tool) => tool.name === "call_contact"));

  const notOffered = selectTools({
    message: "explain photosynthesis",
    hasPcCapabilities: false,
    capabilities: { apps: [], folders: [], sites: [], controls: [] },
  });
  assert.equal(notOffered.some((tool) => tool.name === "call_contact"), false);

  assert.deepEqual(validateCallContact("  Mr   Banda "), { contact: "Mr Banda" });
  for (const bad of ["+265999123456", "0999 000 111", "mr@example.com", "", " a", "A".repeat(121), null, 42]) {
    assert.equal(validateCallContact(bad), null, String(bad));
  }
});

test("a known contact resolves to a tel link, and nothing else leaks", async () => {
  const result = await call({ contact: "mr banda" });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    contact: "mr banda",
    number: "+265 999 123 456",
    tel: "tel:+265999123456",
  });
  assert.equal(result.headers["Cache-Control"], "no-store");

  const local = await call({ contact: "Hope" });
  assert.equal(local.body.tel, "tel:0999000111");
});

test("unconfigured, unknown and unauthenticated calls are refused", async () => {
  assert.equal((await call({ contact: "mr banda" }, {})).status, 401);
  assert.equal((await call({ contact: "mr banda" }, { "x-alice-key": "wrong" })).status, 401);
  assert.equal((await call({ contact: "someone else" })).status, 404);
  assert.equal((await call({ contact: "+265999123456" })).status, 400);

  // A contact whose "number" is not dialable is dropped rather than offered.
  assert.equal((await call({ contact: "bad number" })).status, 404);
  // A name carrying digits is a malformed request, not a contact lookup.
  assert.equal((await call({ contact: "bad 555 name" })).status, 400);

  delete process.env.PHONE_CONTACTS_JSON;
  assert.equal((await call({ contact: "mr banda" })).status, 500);
});
