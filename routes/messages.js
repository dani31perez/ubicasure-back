const express = require("express");
const router = express.Router();
const multer = require("multer");
const { Firestore } = require("@google-cloud/firestore");
const db = new Firestore();
const messageRef = db.collection("messages");
const upload = multer({ storage: multer.memoryStorage() });
const { addFiles } = require("../utils/utils.js");
const { poolPromise } = require("../config/dbConfig");
const { optionalChatIdentity, requireChatIdentity } = require("../middleware/chatIdentity");
const { appendChatMessage, messageTimestamp } = require("../utils/chatMessages");
const { createChatTransmissionStore, isExpiredTransmission, TRANSMISSION_TYPE } = require("../utils/chatTransmissionStore");
const { createChatLive } = require("../utils/chatLive");
const { createChatService, ChatError } = require("../utils/chatService");
const chats = createChatService({ db, poolPromise });
const transmissions = createChatTransmissionStore({ db, chats });
const live = createChatLive({ store: transmissions, requireIdentity: requireChatIdentity });
router.attachLive = live.attach;
router.closeLive = live.close;

/*
  POST /
  Agrega un nuevo mensaje a un chat específico.
*/
router.post("/", upload.single("data"), optionalChatIdentity, async (req, res) => {
  const { chatId, sender, type, position } = req.body;
  const senderName = typeof req.body.senderName === "string" ? req.body.senderName.trim() : "";

  // Validar campos obligatorios
  if (!sender || !chatId || !type || !position || !senderName)
    return res
      .status(400)
      .send("All fields (sender, data, chatId, type, position, senderName) are required.");

  if (typeof type === "string" && type.trim().toLowerCase() === TRANSMISSION_TYPE) {
    return res.status(400).json({ error: "Inicia la transmisión desde la cámara del chat." });
  }

  try {
    // Verificar que el chat exista
    const chatRef = db.collection("chats").doc(chatId);
    const chatDoc = await chatRef.get();
    if (!chatDoc.exists) {
      return res.status(404).send("Chat not found.");
    }
    if (req.chatIdentity) {
      await chats.authorize(chatDoc.data(), req.chatIdentity);
      const participant = chatDoc.data().users?.[req.chatIdentity.kind === "station" ? 1 : 0];
      if (sender !== participant) return res.status(403).json({ error: "El remitente no corresponde a tu sesión." });
    }
    else if (!chatDoc.data().users?.includes(sender)) {
      return res.status(403).json({ error: "El remitente no pertenece a esta conversación." });
    }

    let messageContent;

    if (type === "Imagen") {
      if (!req.file) {
        return res
          .status(400)
          .send("An image file is required for type 'Imagen'.");
      }

      const imageUrlArray = await addFiles([req.file], "chat_images", sender);
      messageContent = imageUrlArray[0];
    } else {
      if (!req.body.data) {
        return res
          .status(400)
          .send("The 'data' field is required for non-image types.");
      }
      messageContent = req.body.data;
    }

    const messageData = {
      sender, data: messageContent, chatId, timestamp: messageTimestamp(), type, position, senderName,
    };
    const saved = await db.runTransaction(async transaction => {
      const current = await transaction.get(chatRef);
      if (!current.exists) return null;
      return appendChatMessage(db, transaction, chatRef, current.data(), messageData);
    });
    if (!saved) return res.status(404).send("Chat not found.");
    res.status(201).json(saved);
  } catch (err) {
    if (err instanceof ChatError) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error("Error adding message:", err);
    res.status(500).send("Error adding message");
  }
});

/*
  GET /getByChat/:chatId
  Obtiene todos los mensajes de un chat específico.
*/
router.get("/getByChat/:chatId", optionalChatIdentity, async (req, res) => {
  const { chatId } = req.params;

  try {
    if (req.chatIdentity) {
      const chat = await db.collection("chats").doc(chatId).get();
      if (!chat.exists) return res.status(404).json({ error: "Chat no encontrado." });
      await chats.authorize(chat.data(), req.chatIdentity);
      if (isExpiredTransmission(chat.data())) await transmissions.end(chatId);
    }
    const messagesQuery = messageRef.where("chatId", "==", chatId);
    const querySnapshot = await messagesQuery.get();

    const messages = querySnapshot.docs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));

    res.status(200).json(messages);
  } catch (error) {
    if (error instanceof ChatError) return res.status(error.status).json({ error: error.message, code: error.code });
    console.error("Error fetching messages by chatId:", error);
    res.status(500).send("Error fetching messages");
  }
});

module.exports = router;
