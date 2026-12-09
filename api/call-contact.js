// Resolves a contact name to a phone number, and only for a name the browser asks
// about after the user has agreed to the card. Numbers live in PHONE_CONTACTS_JSON
// on the server, so the model never sees one and cannot invent one.
//
// This never dials: the browser hands the number to the phone via a `tel:` link.
const { checkAccess } = require("../lib/auth.js");
const { validateCallContact } = require("../lib/tools.js");

const NUMBER_PATTERN = /^\+?[0-9][0-9 ()\-.]{5,19}$/;

function readContacts() {
  let raw;
  try {
    raw = JSON.parse(process.env.PHONE_CONTACTS_JSON || "");
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  const map = new Map();
  for (const [name, number] of Object.entries(raw)) {
    const contact = validateCallContact(name);
    if (!contact) continue;
    const value = typeof number === "string" ? number.trim() : "";
    if (!NUMBER_PATTERN.test(value)) continue;
    // E.164 allows at most 15 digits; fewer than 7 is not a dialable number.
    const digits = value.replace(/[^0-9]/g, "");
    if (digits.length < 7 || digits.length > 15) continue;
    map.set(contact.contact.toLowerCase(), {
      contact: contact.contact,
      number: value,
      tel: `tel:${value.replace(/[^0-9+]/g, "")}`,
    });
  }
  return map;
}

module.exports = async (req, res) => {
  const access = checkAccess(req);
  if (!access.ok) return res.status(401).json({ error: access.error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  const contact = validateCallContact(req.body?.contact);
  if (!contact) return res.status(400).json({ error: "call_contact" });

  const contacts = readContacts();
  if (!contacts) {
    return res.status(500).json({ error: "calls_not_configured" });
  }

  const entry = contacts.get(contact.contact.toLowerCase());
  if (!entry) {
    return res.status(404).json({ error: "unknown_contact" });
  }

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json(entry);
};
