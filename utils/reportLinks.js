class ReportLinkError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const sameEmail = (a, b) => typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
function positiveId(value) {
  return ["string", "number"].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
}
function imageUrls(value) {
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return []; } }
  return Array.isArray(value) ? value.filter(url => typeof url === "string" && /^https?:\/\//i.test(url)) : [];
}
function utcTimestamp(value) {
  if (value == null) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value !== "string") return null;
  let text = value.trim().replace(" ", "T");
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(text)) text += "Z";
  const time = Date.parse(text);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function createReportLinks({ db }) {
  const links = db.collection("reportLinks");
  function matches(link, report) {
    return String(link.reportId) === String(report.reportId) && Number(link.stationId) === Number(report.stationId) &&
      sameEmail(link.userEmail, report.userEmail) && positiveId(link.alertId);
  }
  async function get(report) {
    const snapshot = await links.doc(String(report.reportId)).get();
    if (!snapshot.exists) return positiveId(report.alertId) ? { alertId: String(report.alertId) } : null;
    const link = snapshot.data();
    if (!matches(link, report)) throw new ReportLinkError(409, "invalid_report_link", "No se pudo verificar la alerta vinculada al reporte.");
    return link;
  }
  async function save(report, alertId) {
    const value = { reportId: String(report.reportId), stationId: Number(report.stationId), userEmail: report.userEmail, alertId: String(alertId) };
    if (!positiveId(alertId)) throw new ReportLinkError(400, "invalid_alert", "Selecciona una alerta válida.");
    return db.runTransaction(async transaction => {
      const ref = links.doc(String(report.reportId));
      const old = await transaction.get(ref);
      if (old.exists && (!matches(old.data(), report) || String(old.data().alertId) !== String(alertId))) {
        throw new ReportLinkError(409, "report_already_linked", "Este reporte ya tiene una alerta vinculada.");
      }
      if (!old.exists) transaction.create(ref, value);
      return value;
    });
  }
  return { get, save };
}

function createReportDetailHandlers({ poolPromise, links, chats }) {
  async function reportFor(req) {
    if (!positiveId(req.params.reportId)) throw new ReportLinkError(400, "invalid_report", "Selecciona un reporte válido.");
    const pool = await poolPromise;
    const [rows] = await pool.execute("SELECT * FROM Reports WHERE reportId = ? AND stationId = ?", [req.params.reportId, req.member.stationId]);
    if (!rows.length) throw new ReportLinkError(404, "report_not_found", "Reporte no encontrado en tu estación.");
    return rows[0];
  }
  async function detail(report) {
    const link = await links.get(report);
    let alert = null;
    if (link) {
      const pool = await poolPromise;
      const [rows] = await pool.execute(`
        SELECT alertId, email, images, DATE_FORMAT(fechaCreacion, '%Y-%m-%dT%H:%i:%sZ') AS createdAt
        FROM Alerts WHERE alertId = ? AND email = ?
      `, [link.alertId, report.userEmail]);
      if (rows.length) alert = { alertId: String(rows[0].alertId), createdAt: utcTimestamp(rows[0].createdAt), images: imageUrls(rows[0].images) };
    }
    const chat = await chats.findExisting(report.userEmail, report.stationId);
    return { reportId: Number(report.reportId), alert, canLinkAlert: !link,
      chatId: chat?.id ?? null, chatUserName: chat?.data().userName ?? null,
      anchorAt: alert?.createdAt ?? utcTimestamp(report.createdAt), anchorSource: alert?.createdAt ? "alert" : "report" };
  }
  const respond = handler => async (req, res) => {
    res.set("Cache-Control", "no-store");
    try { await handler(req, res); }
    catch (error) {
      const known = error instanceof ReportLinkError || (Number.isInteger(error.status) && typeof error.code === "string");
      if (!known) console.error("report.details.error", { code: error.code });
      res.status(known ? error.status : 503).json({ error: known ? error.message : "No se pudieron consultar los detalles del reporte.",
        code: known ? error.code : "report_details_unavailable" });
    }
  };
  return {
    details: respond(async (req, res) => res.json(await detail(await reportFor(req)))),
    link: respond(async (req, res) => {
      const report = await reportFor(req);
      const alertId = req.body?.alertId;
      if (!positiveId(alertId)) throw new ReportLinkError(400, "invalid_alert", "Selecciona una alerta válida.");
      const pool = await poolPromise;
      const [alerts] = await pool.execute(`
        SELECT a.alertId FROM Alerts a JOIN AlertAttendingStations ats ON ats.alertId = a.alertId
        WHERE a.alertId = ? AND a.email = ? AND ats.stationId = ?
      `, [alertId, report.userEmail, req.member.stationId]);
      if (!alerts.length) throw new ReportLinkError(403, "alert_not_attended", "Selecciona una alerta de este usuario atendida por tu estación.");
      await links.save(report, alertId);
      res.json(await detail(report));
    }),
    conversation: respond(async (req, res) => {
      const report = await reportFor(req);
      const value = await detail(report);
      if (!value.chatId) throw new ReportLinkError(404, "chat_not_found", "No existe una conversación entre este usuario y tu estación.");
      const chat = await chats.setActive(value.chatId, { kind: "station", email: req.member.email, stationId: req.member.stationId }, true);
      res.json({ chatId: chat.id, userEmail: report.userEmail, userName: chat.userName ?? null,
        station: chat.users[1], anchorAt: value.anchorAt, anchorSource: value.anchorSource });
    }),
  };
}
module.exports = { createReportLinks, createReportDetailHandlers, ReportLinkError, positiveId, utcTimestamp, imageUrls };
