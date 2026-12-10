const { randomUUID } = require("node:crypto");
const { errorCode, tokenHash } = require("./pushNotifications");
const validToken = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/\s/.test(value);
function pushErrorMessage(code) {
  if (["messaging/mismatched-credential", "messaging/sender-id-mismatch"].includes(code)) return "El dispositivo y el servidor pertenecen a proyectos de Firebase diferentes. Revisa la configuración de Firebase de la app y del backend.";
  if (["messaging/registration-token-not-registered", "messaging/invalid-registration-token"].includes(code)) return "Firebase rechazó el registro del dispositivo. Actualiza los avisos y vuelve a probar.";
  if (["messaging/authentication-error", "messaging/third-party-auth-error", "app/invalid-credential"].includes(code)) return "El backend no pudo autenticarse para enviar avisos. Revisa sus credenciales y permisos de FCM.";
  return "Firebase no aceptó el aviso de prueba. Consulta el registro push.send.result del backend.";
}
function createMemberPushHandlers({ poolPromise, sendPush, logger = entry => console.log(JSON.stringify(entry)) }) {
  const wrap = handler => async (req, res) => {
    res.set("Cache-Control", "no-store");
    try { await handler(req, res); }
    catch (error) {
      const token = typeof req.body?.fcmToken === "string" ? req.body.fcmToken : "";
      const sqlMessage = typeof error.sqlMessage === "string" ? (token ? error.sqlMessage.split(token).join("[token oculto]") : error.sqlMessage).slice(0, 1000) : null;
      logger({ severity: "ERROR", event: "push.member.error", code: errorCode(error), stationId: req.member.stationId,
        errno: error.errno ?? null, sqlState: error.sqlState ?? null, sqlMessage });
      res.status(503).json({ error: "No se pudo verificar el registro de avisos en el servidor.", code: "push_registration_unavailable" });
    }
  };
  async function ownMember(req) {
    const pool = await poolPromise;
    const [rows] = await pool.execute("SELECT fcmToken FROM Members WHERE email = ? AND stationId = ?", [req.member.email, req.member.stationId]);
    return rows[0] ?? null;
  }
  return {
    register: wrap(async (req, res) => {
      const token = req.body?.fcmToken;
      if (!validToken(token)) return res.status(400).json({ error: "Token FCM inválido.", code: "invalid_fcm_token" });
      const pool = await poolPromise;
      await pool.execute("UPDATE Members SET fcmToken = ? WHERE email = ? AND stationId = ?", [token, req.member.email, req.member.stationId]);
      const member = await ownMember(req);
      if (!member) return res.status(404).json({ error: "Miembro no encontrado.", code: "member_not_found" });
      if (member.fcmToken !== token) return res.status(409).json({ error: "El registro cambió durante la actualización. Vuelve a intentarlo.", code: "push_registration_changed" });
      logger({ severity: "INFO", event: "push.token.registered", stationId: req.member.stationId, tokenHash: tokenHash(token) });
      res.json({ message: "Token FCM actualizado correctamente.", registered: true });
    }),
    test: wrap(async (req, res) => {
      const token = req.body?.fcmToken;
      if (!validToken(token)) return res.status(400).json({ error: "Actualiza el registro de avisos antes de probar.", code: "invalid_fcm_token" });
      const member = await ownMember(req);
      if (!member?.fcmToken || member.fcmToken !== token) return res.status(409).json({ error: "Este teléfono no coincide con el registrado en el servidor. Pulsa Actualizar avisos y vuelve a probar.", code: "push_device_not_registered" });
      const result = await sendPush([{ ...req.member, fcmToken: member.fcmToken }], { testId: randomUUID() }, { test: true });
      if (result.status !== "accepted") {
        const code = result.errors[0]?.code ?? "push/send_failed";
        return res.status(502).json({ error: pushErrorMessage(code), code });
      }
      res.json({ status: "accepted", message: "Firebase aceptó el aviso de prueba. Revisa las notificaciones del teléfono." });
    }),
  };
}
module.exports = { createMemberPushHandlers };
