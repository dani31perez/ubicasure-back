function messageTimestamp() {
  return new Date().toLocaleString("es-GT", {
    timeZone: "America/Guatemala",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
}

async function appendChatMessage(db, transaction, chatRef, chat, message) {
  const messages = db.collection("messages");
  const prefix = chatRef.id + "_";
  let sequence = 0;
  if (Number.isSafeInteger(chat.lastMessage?.sequence)) {
    sequence = chat.lastMessage.sequence + 1;
  } else if (chat.lastMessage !== null) {
    // Recover the sequence for chats created before lastMessage carried it.
    const history = await transaction.get(messages.where("chatId", "==", chatRef.id).select());
    for (const doc of history.docs) {
      const suffix = doc.id.slice(prefix.length);
      if (doc.id.startsWith(prefix) && /^\d+$/.test(suffix)) {
        sequence = Math.max(sequence, Number(suffix) + 1);
      }
    }
  }

  const ref = messages.doc(prefix + sequence);
  const fromUser = message.sender === chat.users?.[0];
  const senderName = fromUser && message.senderName === message.sender && chat.userName
    ? chat.userName : message.senderName;
  const saved = { ...message, senderName };
  const lastMessage = {
    id: ref.id, sequence, sender: saved.sender, senderName, type: saved.type,
    timestamp: saved.timestamp, data: saved.type === "Imagen" ? "Imagen" : saved.data,
  };
  const updates = { lastMessage, ActiveUser: true, ActiveStation: true };
  if (fromUser && senderName !== saved.sender) updates.userName = senderName;
  transaction.create(ref, saved);
  transaction.update(chatRef, updates);
  return { id: ref.id, ...saved };
}

module.exports = { appendChatMessage, messageTimestamp };
