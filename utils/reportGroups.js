const { alertHasImages, normalizeReliability, reliabilityLevel } = require("./userReliability");
class ReportError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const emailKey = value => typeof value === "string" ? value.trim().toLowerCase() : "";
const positiveId = value => ["string", "number"].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) &&
  Number.isSafeInteger(Number(value)) && Number(value) <= 2147483647;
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
function participants(alerts) {
  const result = new Map();
  for (const alert of alerts) {
    const email = alert.userEmail ?? alert.email;
    const key = emailKey(email);
    if (!key) throw new ReportError(409, "invalid_group_user", "Una alerta del grupo no tiene un usuario válido.");
    const entry = result.get(key) ?? { userEmail: email, userName: alert.userName ?? null, hasImages: false, alertIds: [] };
    entry.hasImages ||= alertHasImages(alert.images);
    entry.alertIds.push(String(alert.alertId));
    result.set(key, entry);
  }
  return [...result.values()].sort((a, b) => emailKey(a.userEmail).localeCompare(emailKey(b.userEmail)));
}
function candidateAlert(row) {
  return { alertId: String(row.alertId), userEmail: row.userEmail ?? row.email, userName: row.userName ?? null,
    hasImages: alertHasImages(row.images), createdAt: utcTimestamp(row.createdAt), reliability: normalizeReliability(row.reliability),
    reliabilityLevel: reliabilityLevel(row.reliability) };
}
module.exports = { ReportError, emailKey, positiveId, imageUrls, utcTimestamp, participants, candidateAlert };
