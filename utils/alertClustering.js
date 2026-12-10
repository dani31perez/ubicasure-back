const groupKey = value => ["number", "string"].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) &&
  Number.isSafeInteger(Number(value)) ? String(Number(value)) : null;
function distanceMeters(a, b) {
  const rad = value => value * Math.PI / 180;
  const dLat = rad(Number(b.latitude) - Number(a.latitude));
  const dLon = rad(Number(b.longitude) - Number(a.longitude));
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(Number(a.latitude))) * Math.cos(rad(Number(b.latitude))) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}
function clusterAlerts(alerts, legacyRadiusMeters = 5) {
  const groups = [];
  const known = new Map();
  const seen = new Set();
  for (const alert of alerts) {
    if (!alert || typeof alert !== "object" || Array.isArray(alert)) continue;
    const alertId = groupKey(alert.alertId);
    if (alertId && seen.has(alertId)) continue;
    if (alertId) seen.add(alertId);
    const combinedId = groupKey(alert.combinedId);
    if (combinedId) {
      if (!known.has(combinedId)) {
        const group = { combinedId, alerts: [] };
        known.set(combinedId, group);
        groups.push(group);
      }
      known.get(combinedId).alerts.push(alert);
    } else {
      // Compatibilidad espacial solo entre alertas anteriores que no tienen ID de grupo.
      let group = groups.find(g => g.combinedId == null && distanceMeters(g.alerts[0], alert) <= legacyRadiusMeters);
      if (!group) { group = { combinedId: null, alerts: [] }; groups.push(group); }
      group.alerts.push(alert);
    }
  }
  return groups.map(group => group.alerts.length === 1 ? group.alerts[0] : group.alerts);
}
module.exports = { clusterAlerts };
