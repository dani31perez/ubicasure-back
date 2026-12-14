const { ACTIVE_ALERT_SQL } = require("./alertLifetime");

async function getOrCreateAlertGroup(connection, latitude, longitude) {
  const [nearby] = await connection.execute(`
    SELECT a.alertId, a.combinedId,
      ST_Distance_Sphere(POINT(a.longitude, a.latitude), POINT(?, ?)) / 1000 AS distanceInKm
    FROM Alerts a
    WHERE ${ACTIVE_ALERT_SQL}
    HAVING distanceInKm <= 5
    ORDER BY a.alertId
    FOR UPDATE
  `, [longitude, latitude]);
  const ids = [...new Set(nearby.map(row => Number(row.combinedId)).filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
  let combinedId;
  if (!ids.length) {
    const [created] = await connection.execute("INSERT INTO AlertGroups () VALUES ()");
    combinedId = created.insertId;
  } else {
    const placeholders = ids.map(() => "?").join(", ");
    await connection.execute(`SELECT combinedId FROM AlertGroups WHERE combinedId IN (${placeholders}) ORDER BY combinedId FOR UPDATE`, ids);
    combinedId = ids[0];
    const merged = ids.slice(1);
    if (merged.length) {
      const slots = merged.map(() => "?").join(", ");
      await connection.execute(`UPDATE Reports SET combinedId = ? WHERE combinedId IN (${slots})`, [combinedId, ...merged]);
      await connection.execute(`UPDATE Alerts SET combinedId = ? WHERE combinedId IN (${slots})`, [combinedId, ...merged]);
      await connection.execute(`DELETE FROM AlertGroups WHERE combinedId IN (${slots})`, merged);
    }
  }
  const ungrouped = nearby.filter(row => row.combinedId == null).map(row => row.alertId);
  if (ungrouped.length) {
    await connection.execute(`UPDATE Alerts SET combinedId = ? WHERE combinedId IS NULL AND alertId IN (${ungrouped.map(() => "?").join(", ")})`, [combinedId, ...ungrouped]);
  }
  return { combinedId, nearbyAlerts: nearby };
}
module.exports = { getOrCreateAlertGroup };
