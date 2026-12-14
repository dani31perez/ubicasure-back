const express = require("express");
const { Firestore } = require("@google-cloud/firestore");
const { poolPromise } = require("../config/dbConfig");
const { createChatService, ChatError } = require("../utils/chatService");
const { optionalChatIdentity, requireChatIdentity } = require("../middleware/chatIdentity");
const router = express.Router();
const chats = createChatService({ db: new Firestore(), poolPromise });
const respond = handler => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try { await handler(req, res); }
  catch (error) {
    if (!(error instanceof ChatError)) console.error("chat.request.error", { code: error.code });
    res.status(error instanceof ChatError ? error.status : 503).json({
      error: error instanceof ChatError ? error.message : "No se pudo consultar la conversación.",
      code: error instanceof ChatError ? error.code : "chat_unavailable",
    });
  }
};
// Las lecturas y el inicio conservan compatibilidad con el cliente de usuarios anterior.
router.post("/", optionalChatIdentity, respond(async (req, res) => {
  let { sender, senderName, receiver, stationId } = req.body ?? {};
  if (req.chatIdentity?.kind === "station") stationId = req.chatIdentity.stationId;
  if (req.chatIdentity?.kind === "user") sender = req.chatIdentity.email;
  if (stationId == null) {
    if (typeof receiver !== "string" || !receiver.trim()) throw new ChatError(400, "invalid_station", "Selecciona una estación.");
    const pool = await poolPromise;
    const [rows] = await pool.execute("SELECT stationId, name FROM Stations WHERE name = ? LIMIT 2", [receiver]);
    if (rows.length !== 1) throw new ChatError(rows.length ? 409 : 404, "invalid_station", "Selecciona una estación registrada por stationId.");
    stationId = rows[0].stationId;
  }
  const result = await chats.getOrCreate({ userEmail: sender, senderName, stationId, identity: req.chatIdentity });
  res.status(result.created ? 201 : 200).json(result.chat);
}));
router.get("/getByUsername/:username", optionalChatIdentity, respond(async (req, res) => {
  res.status(200).json(await chats.list(req.params.username, req.query.stationId, req.chatIdentity));
}));
// Buscar incluye los ocultos y no los reactiva.
router.get("/getByBothUsers/:user1/:user2", optionalChatIdentity, respond(async (req, res) => {
  let stationId = req.chatIdentity?.kind === "station" ? req.chatIdentity.stationId : req.query.stationId;
  if (req.chatIdentity?.kind === "user" && req.chatIdentity.email.toLowerCase() !== req.params.user1.toLowerCase()) {
    throw new ChatError(403, "not_chat_user", "Solo puedes consultar tus conversaciones.");
  }
  if (stationId == null) {
    const pool = await poolPromise;
    const [rows] = await pool.execute("SELECT stationId, name FROM Stations WHERE name = ? LIMIT 2", [req.params.user2]);
    if (rows.length !== 1) throw new ChatError(404, "chat_not_found", "Chat no encontrado.");
    stationId = rows[0].stationId;
  }
  const found = await chats.findExisting(req.params.user1, stationId);
  if (!found) throw new ChatError(404, "chat_not_found", "Chat no encontrado.");
  if (req.chatIdentity) await chats.authorize(found.data(), req.chatIdentity);
  res.json(await chats.presentChat(chats.serializeChat(found), req.chatIdentity));
}));
router.patch("/:chatId/visibility", requireChatIdentity, respond(async (req, res) => {
  if (typeof req.body?.active !== "boolean") throw new ChatError(400, "invalid_visibility", "Envía active como verdadero o falso.");
  const chat = await chats.setActive(req.params.chatId, req.chatIdentity, req.body.active);
  res.json({ message: req.body.active ? "Conversación reactivada." : "Conversación oculta para tu lado.", chat });
}));
// DELETE ya no borra documentos ni mensajes y exige identificar el lado.
router.delete("/:chatId", requireChatIdentity, respond(async (req, res) => {
  await chats.setActive(req.params.chatId, req.chatIdentity, false);
  res.status(200).send("Chat hidden for your side. Messages were preserved.");
}));
module.exports = router;
