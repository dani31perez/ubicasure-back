const { createHash } = require("node:crypto");
class ChatError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const emailKey = value => typeof value === "string" ? value.trim().toLowerCase() : "";
function displayName(value, email) {
  const name = typeof value === "string" ? value.trim() : "";
  return name && emailKey(name) !== emailKey(email) ? name : null;
}
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 1500 && !value.includes("/");
function serializeChat(snapshot, override) {
  const data = override ?? snapshot.data();
  return { ...data, id: snapshot.id, ActiveUser: data.ActiveUser !== false, ActiveStation: data.ActiveStation !== false };
}
function createChatService({ db, poolPromise }) {
  const chats = db.collection("chats");
  const pairs = db.collection("chatPairs");
  async function stationById(id) {
    if (!["string", "number"].includes(typeof id) || !/^[1-9]\d*$/.test(String(id)) ||
        !Number.isSafeInteger(Number(id)) || Number(id) > 4294967295) {
      throw new ChatError(400, "invalid_station", "Selecciona una estación válida.");
    }
    const pool = await poolPromise;
    const [rows] = await pool.execute("SELECT stationId, name FROM Stations WHERE stationId = ?", [Number(id)]);
    if (!rows.length) throw new ChatError(404, "station_not_found", "Estación sin registrar.");
    const station = { ...rows[0], stationId: Number(rows[0].stationId) };
    const [sameName] = await pool.execute("SELECT stationId FROM Stations WHERE name = ? LIMIT 2", [station.name]);
    station.uniqueName = sameName.length === 1 && Number(sameName[0].stationId) === station.stationId;
    return station;
  }
  function belongsToStation(chat, station) {
    return chat.stationId != null ? Number(chat.stationId) === station.stationId
      : station.uniqueName && chat.users?.[1] === station.name;
  }
  async function authorize(chat, identity, station) {
    if (!identity) throw new ChatError(401, "authentication_required", "Inicia sesión para continuar.");
    if (identity.kind === "station") {
      station = station ?? await stationById(identity.stationId);
      if (!belongsToStation(chat, station)) throw new ChatError(403, "not_chat_station", "Este chat no pertenece a tu estación.");
    } else if (!identity.email || emailKey(chat.users?.[0]) !== emailKey(identity.email)) {
      throw new ChatError(403, "not_chat_user", "Este chat no pertenece a tu usuario.");
    }
  }
  async function withStationUserNames(chatList, identity) {
    if (identity?.kind !== "station") return chatList;

    const missingEmails = new Map();
    for (const chat of chatList) {
      const email = chat.users?.[0];
      if (emailKey(email) && !displayName(chat.userName, email)) {
        missingEmails.set(emailKey(email), email);
      }
    }
    if (!missingEmails.size) return chatList;

    let names;
    try {
      const pool = await poolPromise;
      const emails = [...missingEmails.values()];
      const [users] = await pool.execute(
        `SELECT email, fullName FROM Users WHERE email IN (${emails.map(() => "?").join(", ")})`,
        emails
      );
      names = new Map(users.map(user => [emailKey(user.email), displayName(user.fullName, user.email)]));
    } catch (error) {
      console.warn("chat.user_names.error", { code: error.code });
      return chatList;
    }

    return chatList.map(chat => {
      const email = chat.users?.[0];
      const name = names.get(emailKey(email));
      return name && !displayName(chat.userName, email) ? { ...chat, userName: name } : chat;
    });
  }

  async function presentChat(chat, identity) {
    const [result] = await withStationUserNames([chat], identity);
    return result;
  }

  const pairRef = (userEmail, stationId) => pairs.doc(createHash("sha256")
    .update(JSON.stringify([emailKey(userEmail), Number(stationId)])).digest("hex"));
  async function candidates(userEmail, station) {
    const snapshot = await chats.where("users", "array-contains", userEmail).get();
    return snapshot.docs.filter(doc => belongsToStation(doc.data(), station) &&
      emailKey(doc.data().users?.[0]) === emailKey(userEmail)).sort((a, b) => a.id.localeCompare(b.id));
  }
  async function findExisting(userEmail, stationId) {
    const station = await stationById(stationId);
    const mapping = await pairRef(userEmail, stationId).get();
    if (mapping.exists && validId(mapping.data().chatId)) {
      const found = await chats.doc(mapping.data().chatId).get();
      if (found.exists && belongsToStation(found.data(), station) &&
          emailKey(found.data().users?.[0]) === emailKey(userEmail)) return found;
    }
    return (await candidates(userEmail, station))[0] ?? null;
  }
  async function getOrCreate({ userEmail, stationId, senderName, identity }) {
    if (typeof userEmail !== "string" || !userEmail.trim() || userEmail.length > 320) {
      throw new ChatError(400, "invalid_user", "Selecciona el usuario de la conversación.");
    }
    userEmail = userEmail.trim();
    const station = await stationById(stationId);
    if (identity) await authorize({ users: [userEmail, station.name], stationId: station.stationId }, identity, station);
    const existing = await candidates(userEmail, station);
    const mappingRef = pairRef(userEmail, station.stationId);
    const fresh = chats.doc();
    const result = await db.runTransaction(async transaction => {
      const mapping = await transaction.get(mappingRef);
      let target = mapping.exists && validId(mapping.data().chatId) ? chats.doc(mapping.data().chatId)
        : existing[0]?.ref ?? fresh;
      let snapshot = await transaction.get(target);
      if (!snapshot.exists && target.id !== fresh.id) {
        target = existing[0]?.ref ?? fresh;
        snapshot = await transaction.get(target);
      }
      const previous = snapshot.exists ? snapshot.data() : null;
      if (previous && (!belongsToStation(previous, station) || emailKey(previous.users?.[0]) !== emailKey(userEmail))) {
        throw new ChatError(409, "invalid_chat_mapping", "No se pudo identificar la conversación de esta estación.");
      }
      const data = previous ? { ...previous, stationId: station.stationId,
        ActiveUser: previous.ActiveUser !== false, ActiveStation: previous.ActiveStation !== false }
        : { users: [userEmail, station.name], stationId: station.stationId, lastMessage: null, ActiveUser: true, ActiveStation: true };
      data[identity?.kind === "station" ? "ActiveStation" : "ActiveUser"] = true;
      if (!data.userName && typeof senderName === "string" && senderName.trim() && senderName.trim() !== userEmail) {
        data.userName = senderName.trim();
      }
      transaction.set(target, data, { merge: true });
      transaction.set(mappingRef, { chatId: target.id, userEmail, stationId: station.stationId });
      return { created: !previous, chat: serializeChat({ id: target.id }, data) };
    });
    return { ...result, chat: await presentChat(result.chat, identity) };
  }
  async function setActive(chatId, identity, active) {
    if (!validId(chatId)) throw new ChatError(400, "invalid_chat", "El identificador del chat no es válido.");
    const station = identity?.kind === "station" ? await stationById(identity.stationId) : null;
    const result = await db.runTransaction(async transaction => {
      const ref = chats.doc(chatId);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists) throw new ChatError(404, "chat_not_found", "Chat no encontrado.");
      const chat = snapshot.data();
      await authorize(chat, identity, station);
      const flags = { ActiveUser: chat.ActiveUser !== false, ActiveStation: chat.ActiveStation !== false };
      flags[identity.kind === "station" ? "ActiveStation" : "ActiveUser"] = active;
      transaction.update(ref, flags);
      return serializeChat(snapshot, { ...chat, ...flags });
    });
    return active ? presentChat(result, identity) : result;
  }
  async function list(username, stationId, identity) {
    if (identity?.kind === "station") stationId = identity.stationId;
    if (identity?.kind === "user" && emailKey(username) !== emailKey(identity.email)) {
      throw new ChatError(403, "not_chat_user", "Solo puedes consultar tus conversaciones.");
    }
    if (stationId != null) {
      if (identity?.kind === "user") throw new ChatError(403, "not_chat_station", "Tu sesión no es de estación.");
      const station = await stationById(stationId);
      const [modern, legacy] = await Promise.all([
        chats.where("stationId", "==", station.stationId).get(),
        chats.where("users", "array-contains", station.name).get(),
      ]);
      const docs = [...new Map([...modern.docs, ...legacy.docs].map(doc => [doc.id, doc])).values()];
      const visible = docs.filter(doc => belongsToStation(doc.data(), station) && doc.data().ActiveStation !== false)
        .map(doc => serializeChat(doc));
      return withStationUserNames(visible, identity);
    }
    const snapshot = await chats.where("users", "array-contains", username).get();
    return snapshot.docs.filter(doc => doc.data().ActiveUser !== false).map(doc => serializeChat(doc));
  }
  return { stationById, belongsToStation, authorize, findExisting, getOrCreate, setActive, list, serializeChat, presentChat };
}
module.exports = { createChatService, ChatError, serializeChat, validChatId: validId };
