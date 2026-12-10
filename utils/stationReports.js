const { evaluateReliability, reliabilityLevel } = require("./userReliability");
const { ReportError, emailKey, positiveId, participants, candidateAlert } = require("./reportGroups");
const { runSqlTransaction, SqlCommitUnconfirmedError } = require("./sqlTransaction");

function createStationReportHandlers({ poolPromise }) {
  async function candidates(req, res) {
    res.set("Cache-Control", "no-store");
    try {
      const pool = await poolPromise;
      const stationId = req.member.stationId;
      const [rows] = await pool.execute(`
        SELECT a.alertId, a.combinedId, a.email AS userEmail, u.fullName AS userName, a.images,
          DATE_FORMAT(a.fechaCreacion, '%Y-%m-%dT%H:%i:%sZ') AS createdAt, u.reliability,
          EXISTS (SELECT 1 FROM AlertAttendingStations own WHERE own.alertId = a.alertId AND own.stationId = ?) AS attendedByStation
        FROM Alerts a JOIN Users u ON u.email = a.email
        WHERE (
          (a.combinedId IS NOT NULL AND EXISTS (
            SELECT 1 FROM AlertAttendingStations ats JOIN Alerts attended ON attended.alertId = ats.alertId
            WHERE ats.stationId = ? AND attended.combinedId = a.combinedId
          )) OR (a.combinedId IS NULL AND EXISTS (
            SELECT 1 FROM AlertAttendingStations ats WHERE ats.stationId = ? AND ats.alertId = a.alertId
          ))
        ) AND (a.combinedId IS NULL OR NOT EXISTS (
          SELECT 1 FROM Reports r WHERE r.stationId = ? AND r.combinedId = a.combinedId
        ))
        ORDER BY a.fechaCreacion DESC, a.alertId DESC
      `, [stationId, stationId, stationId, stationId]);
      const groups = new Map();
      for (const row of rows) {
        const key = row.combinedId == null ? `alert:${row.alertId}` : `group:${row.combinedId}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      res.json([...groups.values()].map(alerts => {
        const primary = alerts.find(a => Number(a.attendedByStation) === 1) ?? alerts[0];
        const entries = alerts.map(candidateAlert);
        return { ...candidateAlert(primary), combinedId: primary.combinedId == null ? null : Number(primary.combinedId),
          hasImages: entries.some(a => a.hasImages), createdAt: entries[0].createdAt,
          alertCount: entries.length, userCount: participants(alerts).length, alerts: entries };
      }));
    } catch (error) {
      console.error("report.candidates.error", { code: error.code });
      res.status(503).json({ error: "No se pudieron consultar los incidentes para reportar." });
    }
  }

  async function create(req, res) {
    res.set("Cache-Control", "no-store");
    const { alertId, combinedId, isTruthful, userEmail } = req.body ?? {};
    const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
    if ((combinedId == null && alertId == null) || (combinedId != null && !positiveId(combinedId)) || (alertId != null && !positiveId(alertId))) {
      return res.status(400).json({ error: "Selecciona un incidente atendido válido.", code: "invalid_report_selection" });
    }
    if (typeof isTruthful !== "boolean" || !content || content.length > 16000) {
      return res.status(400).json({ error: "Escribe el reporte y selecciona si el incidente fue verídico.", code: "invalid_report_content" });
    }
    try {
      const pool = await poolPromise;
      const result = await runSqlTransaction(pool, async connection => {
        let groupId = combinedId == null ? null : Number(combinedId);
        let seed;
        if (alertId != null) {
          const [rows] = await connection.execute("SELECT alertId, combinedId, email FROM Alerts WHERE alertId = ?", [alertId]);
          seed = rows[0];
          if (!seed) throw new ReportError(404, "alert_not_found", "Alerta no encontrada.");
          if (userEmail != null && emailKey(userEmail) !== emailKey(seed.email)) {
            throw new ReportError(400, "invalid_report_user", "El usuario seleccionado no corresponde a la alerta.");
          }
          if (groupId != null && Number(seed.combinedId) !== groupId) {
            throw new ReportError(409, "group_changed", "El incidente cambió. Actualiza la selección antes de enviar el reporte.");
          }
          groupId = seed.combinedId == null ? null : Number(seed.combinedId);
          if (groupId == null) {
            const [locked] = await connection.execute("SELECT alertId, combinedId, email FROM Alerts WHERE alertId = ? FOR UPDATE", [alertId]);
            if (!locked.length) throw new ReportError(404, "alert_not_found", "Alerta no encontrada.");
            seed = locked[0];
            groupId = seed.combinedId == null ? null : Number(seed.combinedId);
            if (groupId == null) {
              const [attendance] = await connection.execute("SELECT alertId FROM AlertAttendingStations WHERE alertId = ? AND stationId = ?", [alertId, req.member.stationId]);
              if (!attendance.length) throw new ReportError(403, "group_not_attended", "Tu estación debe estar atendiendo este incidente.");
              const [created] = await connection.execute("INSERT INTO AlertGroups () VALUES ()");
              groupId = created.insertId;
              await connection.execute("UPDATE Alerts SET combinedId = ? WHERE alertId = ? AND combinedId IS NULL", [groupId, alertId]);
            }
          }
        }
        const [groups] = await connection.execute("SELECT combinedId FROM AlertGroups WHERE combinedId = ? FOR UPDATE", [groupId]);
        if (!groups.length) throw new ReportError(409, "group_changed", "El incidente cambió. Actualiza la selección antes de enviar el reporte.");
        const [alerts] = await connection.execute("SELECT alertId, combinedId, email, images FROM Alerts WHERE combinedId = ? ORDER BY alertId FOR UPDATE", [groupId]);
        if (!alerts.length) throw new ReportError(409, "empty_group", "El incidente ya no contiene alertas.");
        if (seed && !alerts.some(a => String(a.alertId) === String(seed.alertId))) {
          throw new ReportError(409, "group_changed", "La alerta cambió de grupo. Actualiza la selección.");
        }
        const [attendance] = await connection.execute(`
          SELECT ats.alertId FROM AlertAttendingStations ats JOIN Alerts a ON a.alertId = ats.alertId
          WHERE a.combinedId = ? AND ats.stationId = ? ORDER BY ats.alertId LIMIT 1 FOR UPDATE
        `, [groupId, req.member.stationId]);
        if (!attendance.length) throw new ReportError(403, "group_not_attended", "Tu estación debe estar atendiendo una alerta de este incidente.");
        const [existing] = await connection.execute("SELECT reportId FROM Reports WHERE stationId = ? AND combinedId = ? LIMIT 1 FOR UPDATE", [req.member.stationId, groupId]);
        if (existing.length) throw new ReportError(409, "group_already_reported", "Tu estación ya generó un reporte de este incidente.");
        const people = participants(alerts);
        const [users] = await connection.execute(`SELECT email, fullName, reliability FROM Users WHERE email IN (${people.map(() => "?").join(", ")}) ORDER BY email FOR UPDATE`, people.map(p => p.userEmail));
        const byEmail = new Map(users.map(u => [emailKey(u.email), u]));
        if (people.some(p => !byEmail.has(emailKey(p.userEmail)))) {
          throw new ReportError(409, "group_user_missing", "No se pudo verificar a todos los usuarios del incidente.");
        }
        const primary = seed ?? alerts.find(a => String(a.alertId) === String(attendance[0].alertId)) ?? alerts[0];
        const primaryEmail = byEmail.get(emailKey(primary.email)).email;
        const [insert] = await connection.execute(`
          INSERT INTO Reports (stationId, memberEmail, userEmail, content, combinedId) VALUES (?, ?, ?, ?, ?)
        `, [req.member.stationId, req.member.email, primaryEmail, content, groupId]);
        const reliabilityUpdates = [];
        for (const person of people) {
          const user = byEmail.get(emailKey(person.userEmail));
          const evaluation = evaluateReliability(user.reliability, { isTruthful, hasImages: person.hasImages });
          await connection.execute("UPDATE Users SET reliability = ? WHERE email = ?", [evaluation.after, user.email]);
          reliabilityUpdates.push({ ...person, userEmail: user.email, userName: user.fullName ?? null, ...evaluation,
            reliabilityLevel: reliabilityLevel(evaluation.after) });
        }
        const primaryUpdate = reliabilityUpdates.find(u => emailKey(u.userEmail) === emailKey(primaryEmail));
        return { message: "Reporte creado exitosamente.", reportId: insert.insertId, combinedId: groupId,
          alertCount: alerts.length, userCount: people.length, reliabilityUpdates,
          reliabilityAfter: primaryUpdate.after, reliabilityLevel: primaryUpdate.reliabilityLevel };
      });
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof ReportError) return res.status(error.status).json({ error: error.message, code: error.code });
      console.error("report.create.error", {
        code: error.code,
        errno: error.errno,
        sqlState: error.sqlState,
        sqlMessage: error.sqlMessage
      });
      const uncertain = error instanceof SqlCommitUnconfirmedError;
      res.status(503).json({ error: uncertain
        ? "No se pudo confirmar el guardado. Revisa la lista de reportes antes de volver a enviarlo."
        : "No se pudo guardar el reporte. Vuelve a intentarlo.", code: uncertain ? "report_commit_unconfirmed" : "report_not_saved" });
    }
  }
  return { create, candidates };
}
module.exports = { createStationReportHandlers };
