// The key-less word study routes in one Vercel Function. Hobby allows 12 functions
// per deployment, so /api/define, /api/related and /api/wiki became one route with an
// action: /api/look?action=define, ?action=related, ?action=wiki. Rewrites in
// vercel.json keep the old paths working for anything that still calls them.
const { define, related, wiki } = require("../lib/look.js");

const HANDLERS = {
  define,
  definition: define,
  related,
  synonyms: related,
  wiki,
  wikipedia: wiki,
};

function readAction(req) {
  const value = req.query?.action ?? req.body?.action;
  const action = typeof value === "string" ? value.trim().toLowerCase() : "";
  return HANDLERS[action] ? action : "";
}

module.exports = async (req, res) => {
  const action = readAction(req);
  if (!action) {
    return res.status(400).json({
      error: "action",
      message: "Use ?action=define, ?action=related or ?action=wiki.",
    });
  }
  return HANDLERS[action](req, res);
};

module.exports.readAction = readAction;
