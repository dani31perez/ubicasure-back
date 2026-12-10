const { authenticateMember } = require("./jwt");
const authenticateUser = require("./authenticateUser");

// El contenido sin verificar solo elige el verificador. La firma y los permisos se verifican después.
function isFirebaseToken(token) {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof claims.iss === "string" && claims.iss.startsWith("https://securetoken.google.com/");
  } catch { return false; }
}
function createChatIdentity({ memberMiddleware = authenticateMember, userMiddleware = authenticateUser } = {}) {
  function optional(req, res, next) {
    const header = req.headers.authorization;
    if (!header) return next();
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return res.status(401).json({ error: "Token no proporcionado." });
    const firebase = isFirebaseToken(header.slice(7));
    return (firebase ? userMiddleware : memberMiddleware)(req, res, () => {
      req.chatIdentity = firebase ? { kind: "user", email: req.user.email }
        : { kind: "station", email: req.member.email, stationId: req.member.stationId };
      next();
    });
  }
  function required(req, res, next) {
    return optional(req, res, () => {
      if (!req.chatIdentity) return res.status(401).json({ error: "Inicia sesión para cambiar la visibilidad del chat." });
      next();
    });
  }
  return { optional, required };
}
const chatIdentity = createChatIdentity();
module.exports = { createChatIdentity, optionalChatIdentity: chatIdentity.optional, requireChatIdentity: chatIdentity.required };
