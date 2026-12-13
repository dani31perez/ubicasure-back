const { appendChatMessage, messageTimestamp } = require("./chatMessages");
const { ChatError, validChatId } = require("./chatService");

const TRANSMISSION_TYPE = "transmision";
const LEASE_MS = 60_000;
const ENDED = { data: "Transmisión finalizada", transmissionStatus: "finalizada" };

function isExpiredTransmission(chat, now = Date.now()) {
  return Boolean(chat?.activeTransmission && chat.activeTransmission.expiresAt <= now);
}

function createChatTransmissionStore({ db, chats, now = Date.now }) {
  const chatCollection = db.collection("chats");
  const messages = db.collection("messages");

  function readMessage(transaction, id) {
    return validChatId(id) ? transaction.get(messages.doc(id)) : null;
  }

  function markEnded(transaction, snapshot, chatId) {
    const message = snapshot?.data();
    if (message?.chatId !== chatId || message.type !== TRANSMISSION_TYPE) return null;
    if (message.transmissionStatus === "activa") transaction.update(snapshot.ref, ENDED);
    return { id: snapshot.id, ...message, ...ENDED };
  }

  async function authorize(chatId, identity) {
    const snapshot = await chatCollection.doc(chatId).get();
    if (!snapshot.exists) throw new ChatError(404, "chat_not_found", "Este chat ya no está disponible.");
    await chats.authorize(snapshot.data(), identity);
  }

  async function start(chatId, identity) {
    const chatRef = chatCollection.doc(chatId);
    return db.runTransaction(async transaction => {
      const snapshot = await transaction.get(chatRef);
      if (!snapshot.exists) throw new ChatError(404, "chat_not_found", "Este chat ya no está disponible.");
      const chat = snapshot.data();
      await chats.authorize(chat, identity);
      const current = chat.activeTransmission;
      const time = now();
      if (current && !isExpiredTransmission(chat, time)) {
        throw new ChatError(409, "transmission_active", "Ya hay una transmisión en este chat.");
      }
      const previous = await readMessage(transaction, current?.messageId);
      const sender = chat.users[0];
      const expiresAt = time + LEASE_MS;
      const message = await appendChatMessage(db, transaction, chatRef, chat, {
        chatId, sender, senderName: chat.userName || sender, position: "right",
        type: TRANSMISSION_TYPE, data: "Transmisión en vivo", timestamp: messageTimestamp(),
        transmissionStatus: "activa", transmissionExpiresAt: expiresAt,
      });
      markEnded(transaction, previous, chatId);
      transaction.update(chatRef, { activeTransmission: { messageId: message.id, expiresAt } });
      return message;
    });
  }

  function renew(chatId, messageId) {
    const ref = chatCollection.doc(chatId);
    return db.runTransaction(async transaction => {
      const chat = (await transaction.get(ref)).data();
      const time = now();
      if (chat?.activeTransmission?.messageId !== messageId || isExpiredTransmission(chat, time)) {
        return false;
      }
      const expiresAt = time + LEASE_MS;
      transaction.update(ref, { "activeTransmission.expiresAt": expiresAt });
      transaction.update(messages.doc(messageId), { transmissionExpiresAt: expiresAt });
      return true;
    });
  }

  function end(chatId, messageId) {
    const ref = chatCollection.doc(chatId);
    return db.runTransaction(async transaction => {
      const chat = (await transaction.get(ref)).data();
      const lease = chat?.activeTransmission;
      // A read recovering an interrupted stream may only end an expired lease.
      if (!messageId && !isExpiredTransmission(chat, now())) return null;
      const id = messageId || lease.messageId;
      const message = markEnded(transaction, await readMessage(transaction, id), chatId);
      if (lease?.messageId === id) {
        const updates = { activeTransmission: null };
        if (message && chat.lastMessage?.id === id) updates["lastMessage.data"] = message.data;
        transaction.update(ref, updates);
      }
      return message;
    });
  }

  return { authorize, start, renew, end };
}

module.exports = { createChatTransmissionStore, isExpiredTransmission, TRANSMISSION_TYPE };
