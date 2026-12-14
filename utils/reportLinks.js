const { ReportError, emailKey, positiveId, utcTimestamp, imageUrls } = require("./reportGroups");
const { runSqlTransaction } = require("./sqlTransaction");
const { ACTIVE_ALERT_SQL } = require("./alertLifetime");

// Reports.combinedId y Alerts.combinedId son la única relación del reporte.
function createReportDetailHandlers({ poolPromise, chats }) {
  async function context(req) {
    if (!positiveId(req.params.reportId)) throw new ReportError(400, "invalid_report", "Selecciona un reporte válido.");
    const pool = await poolPromise;
    return runSqlTransaction(pool, async connection => {
      const [reports] = await connection.execute(`
        SELECT r.*, DATE_FORMAT(r.createdAt, '%Y-%m-%dT%H:%i:%sZ') AS createdAt
        FROM Reports r WHERE r.reportId = ? AND r.stationId = ?
      `, [req.params.reportId, req.member.stationId]);
      if (!reports.length) throw new ReportError(404, "report_not_found", "Reporte no encontrado en tu estación.");
      const report = reports[0];
      let alerts = [];
      if (report.combinedId != null) {
        [alerts] = await connection.execute(`
          SELECT a.alertId, a.combinedId, a.email AS userEmail, u.fullName AS userName,
            a.images, (${ACTIVE_ALERT_SQL}) AS active, a.latitude, a.longitude,
            DATE_FORMAT(a.fechaCreacion, '%Y-%m-%dT%H:%i:%sZ') AS createdAt
          FROM Alerts a LEFT JOIN Users u ON u.email = a.email
          WHERE a.combinedId = ? ORDER BY a.fechaCreacion, a.alertId
        `, [report.combinedId]);
      }
      return { report, alerts };
    });
  }
  const respond = handler => async (req, res) => {
    res.set("Cache-Control", "no-store");
    try { await handler(req, res); }
    catch (error) {
      const known = error instanceof ReportError || (Number.isInteger(error.status) && typeof error.code === "string");
      if (!known) console.error("report.details.error", { code: error.code });
      res.status(known ? error.status : 503).json({ error: known ? error.message : "No se pudieron consultar los detalles del reporte.",
        code: known ? error.code : "report_details_unavailable" });
    }
  };
  return {
    details: respond(async (req, res) => {
      const { report, alerts } = await context(req);
      const emails = [...new Map((alerts.length ? alerts.map(a => a.userEmail) : [report.userEmail]).map(email => [emailKey(email), email]))];
      const lookup = new Map(await Promise.all(emails.map(async ([key, email]) => {
        try { return [key, { chat: await chats.findExisting(email, report.stationId), unavailable: false }]; }
        catch { return [key, { chat: null, unavailable: true }]; }
      })));
      const entries = alerts.map(a => {
        const info = lookup.get(emailKey(a.userEmail));
        return { alertId: String(a.alertId), userEmail: a.userEmail, userName: a.userName ?? null,
          createdAt: utcTimestamp(a.createdAt), images: imageUrls(a.images), active: Number(a.active) === 1,
          latitude: Number(a.latitude), longitude: Number(a.longitude),
          chatId: info?.chat?.id ?? null, chatLookupUnavailable: info?.unavailable ?? false };
      });
      const primary = entries.find(a => emailKey(a.userEmail) === emailKey(report.userEmail)) ?? entries[0] ?? null;
      const fallbackChat = lookup.get(emailKey(report.userEmail));
      res.json({ reportId: Number(report.reportId), combinedId: report.combinedId == null ? null : Number(report.combinedId),
        alerts: entries, alertCount: entries.length, userCount: new Set(entries.map(a => emailKey(a.userEmail))).size,
        legacyUnlinked: report.combinedId == null,
        // Campos de compatibilidad para la pantalla anterior, sin permitir vincular a mano.
        alert: primary, canLinkAlert: false, chatId: primary?.chatId ?? fallbackChat?.chat?.id ?? null,
        chatUserName: primary?.userName ?? fallbackChat?.chat?.data().userName ?? null,
        chatLookupUnavailable: fallbackChat?.unavailable ?? false,
        anchorAt: primary?.createdAt ?? utcTimestamp(report.createdAt), anchorSource: primary?.createdAt ? "alert" : "report" });
    }),
    conversation: respond(async (req, res) => {
      const { report, alerts } = await context(req);
      const selected = req.body?.alertId;
      if (selected != null && !positiveId(selected)) throw new ReportError(400, "invalid_alert", "Selecciona una alerta válida del reporte.");
      const alert = selected == null ? alerts.find(a => emailKey(a.userEmail) === emailKey(report.userEmail)) ?? alerts[0]
        : alerts.find(a => String(a.alertId) === String(selected));
      if (selected != null && !alert) throw new ReportError(403, "alert_not_in_report", "Esta alerta no pertenece al grupo del reporte.");
      const userEmail = alert?.userEmail ?? report.userEmail;
      const existing = await chats.findExisting(userEmail, report.stationId);
      if (!existing) throw new ReportError(404, "chat_not_found", "No existe una conversación entre este usuario y tu estación.");
      const chat = await chats.setActive(existing.id, { kind: "station", email: req.member.email, stationId: req.member.stationId }, true);
      res.json({ chatId: chat.id, userEmail, userName: alert?.userName ?? chat.userName ?? null, station: chat.users[1],
        combinedId: report.combinedId == null ? null : Number(report.combinedId), alertId: alert ? String(alert.alertId) : null,
        anchorAt: utcTimestamp(alert?.createdAt) ?? utcTimestamp(report.createdAt), anchorSource: alert?.createdAt ? "alert" : "report" });
    }),
    obsoleteLink: respond(async (req, res) => {
      await context(req);
      res.status(410).json({ code: "report_uses_combined_id", error: "La relación del reporte se consulta por combinedId. Actualiza la aplicación." });
    }),
  };
}
module.exports = { createReportDetailHandlers };
