const { createHmac, randomUUID } = require("node:crypto");
const { STATUS_CODES } = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { WebSocket, WebSocketServer } = require("ws");
const { ChatError, validChatId } = require("./chatService");

const LIVE_PATH = /^\/chats\/([^/]+)\/live\/?$/;
const HEARTBEAT_MS = 15_000;
const MAX_CONNECTIONS = 400;
const SIGNALS_PER_WINDOW = 120;

function iceServers(env = process.env) {
  const servers = [{ urls: ["stun:stun.l.google.com:19302"] }];
  const turn = (env.LIVE_TURN_URLS || "").split(",").map(url => url.trim()).filter(Boolean);
  if (turn.length && env.LIVE_TURN_SECRET) {
    // coturn REST API credentials expire and never expose its shared secret.
    const username = String(Math.floor(Date.now() / 1000) + 7200) + ":" + randomUUID();
    const credential = createHmac("sha1", env.LIVE_TURN_SECRET).update(username).digest("base64");
    servers.push({ urls: turn, username, credential });
  }
  return servers;
}

function authenticate(request, requireIdentity) {
  return new Promise((resolve, reject) => {
    let status = 401;
    const response = {
      status(value) { status = value; return this; },
      json() {
        reject(new ChatError(status, "unauthorized", "Inicia sesión para abrir la transmisión."));
        return this;
      },
    };
    Promise.resolve().then(() => requireIdentity(request, response, () => {
      const exp = (request.user ?? request.member)?.exp;
      if (!request.chatIdentity?.email || !Number.isFinite(exp) || exp * 1000 <= Date.now()) {
        reject(new ChatError(401, "unauthorized", "Inicia sesión para abrir la transmisión."));
      } else {
        resolve({ ...request.chatIdentity, exp });
      }
    })).catch(reject);
  });
}

function send(client, payload) {
  if (client?.readyState !== WebSocket.OPEN) return;
  if (client.bufferedAmount > 128 * 1024) {
    client.terminate();
    return;
  }
  client.send(JSON.stringify(payload), error => { if (error) client.terminate(); });
}

function rejectUpgrade(socket, status, message) {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: message });
  socket.end("HTTP/1.1 " + status + " " + STATUS_CODES[status] + "\r\nConnection: close\r\n" +
    "Content-Type: application/json\r\nContent-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
}

function signalPayload(message, role) {
  if ((message.type === "live.offer" && role === "publisher") ||
      (message.type === "live.answer" && role === "viewer")) {
    return typeof message.sdp === "string" && message.sdp.length > 0 && message.sdp.length <= 48_000
      ? { sdp: message.sdp } : null;
  }
  if (message.type === "live.ice" && typeof message.candidate === "string" &&
      message.candidate.length > 0 && message.candidate.length <= 2048 &&
      (message.sdpMid === null || (typeof message.sdpMid === "string" && message.sdpMid.length <= 64)) &&
      Number.isInteger(message.sdpMLineIndex) && message.sdpMLineIndex >= 0 && message.sdpMLineIndex < 32) {
    return { candidate: message.candidate, sdpMid: message.sdpMid, sdpMLineIndex: message.sdpMLineIndex };
  }
  return null;
}

function createChatLive({ store, requireIdentity, logger = console }) {
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  const sessions = new Map();
  const pending = new Set();
  const connections = new Map();
  let server;
  let timer;
  let closing = false;

  async function writeEnd(chatId, messageId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await store.end(chatId, messageId); }
      catch (error) {
        if (attempt === 2) {
          logger.error("No se pudo finalizar el mensaje de transmisión", error.code);
          return null;
        }
        await delay(300 * (attempt + 1));
      }
    }
  }

  function endSession(session, reason) {
    if (session.ending) return session.ending;
    if (sessions.get(session.chatId) === session) sessions.delete(session.chatId);
    session.ending = (async () => {
      const message = await writeEnd(session.chatId, session.messageId);
      const clients = [session.publisher, ...Array.from(session.viewers.values(), viewer => viewer.socket)];
      session.viewers.clear();
      for (const ws of clients) {
        send(ws, { type: "live.ended", messageId: session.messageId, reason, message });
        ws.close(1000, "transmission_ended");
      }
    })();
    return session.ending;
  }

  function dropViewer(session, viewer, reason) {
    if (!session.viewers.delete(viewer.id)) return;
    send(session.publisher, { type: "live.viewer_left", viewerId: viewer.id });
    viewer.socket.close(1000, reason);
  }

  function failConnection(ws, error) {
    if (!(error instanceof ChatError)) logger.error("Error en conexión de video", error.code);
    send(ws, {
      type: "live.error", code: error.code || "unavailable",
      message: error instanceof ChatError ? error.message : "No se pudo abrir la transmisión.",
    });
    ws.close(1008, "live_error");
  }

  function handleSignal(ws, connection, raw, binary) {
    const { session, role } = connection;
    if (!session || session.ending) return;
    const time = Date.now();
    if (connection.identity.exp * 1000 <= time) { ws.terminate(); return; }
    if (time >= connection.windowEnd) {
      connection.windowEnd = time + 10_000;
      connection.count = 0;
      connection.windowLimit = 0;
    }
    const peerCount = role === "publisher" ? Math.max(1, session.viewers.size) : 1;
    connection.windowLimit = Math.max(connection.windowLimit, SIGNALS_PER_WINDOW * peerCount);
    if (++connection.count > connection.windowLimit) { ws.close(1008, "signal_rate"); return; }
    let message;
    try { if (!binary) message = JSON.parse(raw.toString()); } catch {}
    if (!message || typeof message.type !== "string") { ws.close(1008, "invalid_signal"); return; }
    if (role === "publisher" && message.type === "live.stop") {
      void endSession(session, "publisher_stopped");
      return;
    }
    const viewer = session.viewers.get(message.viewerId);
    if (!viewer || (role === "viewer" && viewer.socket !== ws)) return;
    if (role === "publisher" && message.type === "live.viewer_failed") {
      dropViewer(session, viewer, "media_connection_failed");
      return;
    }
    const payload = signalPayload(message, role);
    if (!payload) { ws.close(1008, "invalid_signal"); return; }
    send(role === "publisher" ? viewer.socket : session.publisher, {
      type: message.type, viewerId: viewer.id, ...payload,
    });
  }

  async function connect(ws, identity, { chatId, role, sessionId, multipleViewers }) {
    const connection = { role, identity, alive: true, session: null, viewer: null, windowEnd: 0, windowLimit: 0, count: 0 };
    connections.set(ws, connection);
    ws.on("pong", () => { connection.alive = true; });
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      connections.delete(ws);
      const session = connection.session;
      if (!session || session.ending) return;
      if (role === "publisher") void endSession(session, "publisher_disconnected");
      else if (connection.viewer) dropViewer(session, connection.viewer, "viewer_disconnected");
    });
    ws.on("message", (raw, binary) => handleSignal(ws, connection, raw, binary));

    if (role === "publisher") {
      const message = await store.start(chatId, identity);
      if (closing || ws.readyState !== WebSocket.OPEN) {
        await writeEnd(chatId, message.id);
        return;
      }
      const previous = sessions.get(chatId);
      if (previous) void endSession(previous, "session_replaced");
      const session = { chatId, messageId: message.id, publisher: ws, multipleViewers, viewers: new Map() };
      sessions.set(chatId, session);
      connection.session = session;
      send(ws, { type: "live.ready", role, message, iceServers: iceServers() });
    } else {
      const session = sessions.get(chatId);
      if (!session || session.messageId !== sessionId || session.publisher.readyState !== WebSocket.OPEN) {
        throw new ChatError(404, "transmission_unavailable", "La transmisión ya no está disponible en esta conexión.");
      }
      if (!session.multipleViewers && session.viewers.size) {
        throw new ChatError(409, "viewer_busy", "El usuario debe actualizar Ubicasure para admitir a más de un visor.");
      }
      const viewer = { id: randomUUID(), socket: ws };
      session.viewers.set(viewer.id, viewer);
      connection.session = session;
      connection.viewer = viewer;
      send(ws, { type: "live.ready", role, messageId: sessionId, viewerId: viewer.id, iceServers: iceServers() });
      send(session.publisher, { type: "live.viewer_joined", viewerId: viewer.id });
    }
  }

  function upgrade(request, socket, head) {
    let url;
    try { url = new URL(request.url, "http://localhost"); } catch { return; }
    const match = LIVE_PATH.exec(url.pathname);
    if (!match) return;
    socket.on("error", () => socket.destroy());
    if (closing || connections.size + pending.size >= MAX_CONNECTIONS) {
      rejectUpgrade(socket, 503, "El video en vivo no está disponible por el momento.");
      return;
    }

    const timeout = setTimeout(() => socket.destroy(), 10_000).unref();
    pending.add(socket);
    socket.once("close", () => { clearTimeout(timeout); pending.delete(socket); });
    void (async () => {
      const chatId = decodeURIComponent(match[1]);
      const role = url.searchParams.get("role");
      const sessionId = url.searchParams.get("sessionId");
      const multipleViewers = url.searchParams.get("multipleViewers") === "1";
      if (!validChatId(chatId) || chatId === "." || chatId === ".." ||
          url.searchParams.has("token") || url.searchParams.has("access_token") ||
          !["publisher", "viewer"].includes(role) || (role === "viewer" && !validChatId(sessionId))) {
        throw new ChatError(400, "invalid_request", "La solicitud de video no es válida.");
      }
      const identity = await authenticate(request, requireIdentity);
      const expectedKind = role === "publisher" ? "user" : "station";
      if (identity.kind !== expectedKind) {
        throw new ChatError(403, "invalid_role", "Esta cuenta no tiene permiso para ese rol.");
      }
      if (role === "viewer") await store.authorize(chatId, identity);
      if (closing || socket.destroyed) return;
      pending.delete(socket);
      clearTimeout(timeout);
      wsServer.handleUpgrade(request, socket, head, ws => {
        void connect(ws, identity, { chatId, role, sessionId, multipleViewers }).catch(error => failConnection(ws, error));
      });
    })().catch(error => {
      if (!(error instanceof ChatError) && !(error instanceof URIError)) {
        logger.error("Error al autorizar video en vivo", error.code);
      }
      const status = error instanceof URIError ? 400 : error instanceof ChatError ? error.status : 503;
      rejectUpgrade(socket, status, error instanceof ChatError ? error.message : "No se pudo abrir la transmisión.");
    });
  }

  function heartbeat() {
    for (const [ws, connection] of connections) {
      if (!connection.alive || connection.identity.exp * 1000 <= Date.now()) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) {
        connection.alive = false;
        ws.ping();
      }
    }
    for (const session of sessions.values()) {
      if (session.renewing || session.publisher.readyState !== WebSocket.OPEN) continue;
      session.renewing = true;
      void store.renew(session.chatId, session.messageId)
        .then(active => { if (!active) return endSession(session, "session_expired"); })
        .catch(error => {
          logger.error("No se pudo renovar la transmisión", error.code);
          return endSession(session, "session_unavailable");
        })
        .finally(() => { session.renewing = false; });
    }
  }

  return {
    attach(httpServer) {
      server = httpServer;
      server.on("upgrade", upgrade);
      timer = setInterval(heartbeat, HEARTBEAT_MS).unref();
    },
    async close() {
      closing = true;
      clearInterval(timer);
      server?.removeListener("upgrade", upgrade);
      for (const socket of pending) socket.destroy();
      await Promise.all([...sessions.values()].map(session => endSession(session, "server_shutdown")));
      for (const ws of wsServer.clients) ws.terminate();
      wsServer.close();
    },
  };
}

module.exports = { createChatLive, LIVE_PATH };
