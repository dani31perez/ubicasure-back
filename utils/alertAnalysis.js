const { randomUUID } = require("node:crypto");
const { ACTIVE_ALERT_SQL, ALERT_ACTIVE_REMAINING_SQL } = require("./alertLifetime");
const { runSqlTransaction } = require("./sqlTransaction");

const ANALYSIS_TIMEOUT_MS = 165_000;
const ANALYSIS_LEASE_MS = 180_000;

function parseJson(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}

function asArray(value) {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? parsed : [];
}

function hasAnalysisLease(value) {
  return typeof parseJson(value)?.analysisLeaseId === "string";
}

function createAlertAnalysisHandlers({ poolPromise, detectIncident, loadTips, refreshAlerts }) {
  async function analysisResponse(alertId, analysis) {
    const errors = analysis.flatMap((result, imageIndex) => result == null
      ? [{ imageIndex, error: "No fue posible analizar esta imagen." }] : []);
    let tips = [];
    let tipsStatus = "available";
    try { tips = await loadTips(analysis); }
    catch { tipsStatus = "unavailable"; }
    return { alertId, analysis, errors, tips, tipsStatus };
  }

  async function active(req, res) {
    res.set("Cache-Control", "no-store");
    const email = req.user.email;
    if (!email) return res.status(403).json({ error: "La cuenta debe tener un correo asociado." });

    try {
      const pool = await poolPromise;
      const [[alert]] = await pool.execute(`
        SELECT a.alertId, a.images, a.analysis, ${ALERT_ACTIVE_REMAINING_SQL} AS activeRemainingMillis
        FROM Alerts a WHERE a.email = ? AND ${ACTIVE_ALERT_SQL}
        ORDER BY a.fechaCreacion DESC, a.alertId DESC LIMIT 1
      `, [email]);
      if (!alert) return res.status(204).end();

      const receivedAt = performance.now();
      const images = asArray(alert.images);
      const analysis = asArray(alert.analysis);
      const details = analysis.length ? await analysisResponse(alert.alertId, analysis) : null;
      const activeRemainingMillis = Math.max(0, Number(alert.activeRemainingMillis)
        - Math.ceil(performance.now() - receivedAt));
      if (activeRemainingMillis === 0) return res.status(204).end();
      res.json({
        alertId: alert.alertId,
        images,
        analysisRequired: images.length > 0 && !details,
        activeRemainingMillis,
        ...details,
      });
    } catch (error) {
      console.error("Error al recuperar la última alerta:", error.code);
      res.status(500).json({ error: "No fue posible recuperar la alerta." });
    }
  }

  function claimAnalysis(pool, alertId, email) {
    return runSqlTransaction(pool, async connection => {
      const [[alert]] = await connection.execute(`
        SELECT a.alertId, a.images, a.analysis, (${ACTIVE_ALERT_SQL}) AS active
        FROM Alerts a WHERE a.alertId = ? AND a.email = ? FOR UPDATE
      `, [alertId, email]);
      if (!alert) return { status: 404, error: "Alerta no encontrada." };
      if (!alert.active) return { status: 409, error: "La alerta está desactivada." };

      const analysis = asArray(alert.analysis);
      if (analysis.length) return { alertId: alert.alertId, analysis };

      const images = asArray(alert.images);
      if (!images.length || images.some(url => typeof url !== "string" || !url)) {
        return { status: 400, error: "La alerta no tiene imágenes para analizar." };
      }

      const previous = parseJson(alert.analysis);
      const now = Date.now();
      if (previous?.analysisLeaseId && previous.leaseExpiresAt > now) {
        return { status: 202 };
      }

      // Keep the lock only during this transaction, before calling the model.
      const analysisLeaseId = randomUUID();
      await connection.execute("UPDATE Alerts SET analysis = ? WHERE alertId = ? AND email = ?", [
        JSON.stringify({ analysisLeaseId, leaseExpiresAt: now + ANALYSIS_LEASE_MS }), alertId, email,
      ]);
      return { alertId: alert.alertId, images, analysisLeaseId };
    });
  }

  function pending(res, alertId) {
    return res.set("Retry-After", "3").status(202).json({ alertId, status: "processing" });
  }

  async function analyze(req, res) {
    res.set("Cache-Control", "no-store");
    const { alertId } = req.params;
    const email = req.user.email;
    if (!email) return res.status(403).json({ error: "La cuenta debe tener un correo asociado." });
    if (!/^[1-9]\d*$/.test(alertId)) {
      return res.status(400).json({ error: "El identificador de alerta no es válido." });
    }

    try {
      const pool = await poolPromise;
      const claim = await claimAnalysis(pool, alertId, email);
      if (claim.error) return res.status(claim.status).json({ error: claim.error });
      if (claim.status === 202) return pending(res, alertId);

      let analysis = claim.analysis;
      if (!analysis) {
        const signal = AbortSignal.timeout(ANALYSIS_TIMEOUT_MS);
        analysis = await Promise.all(claim.images.map(async image => {
          try {
            const result = await detectIncident(image, signal);
            return result?.success === true && typeof result.incident_detected === "boolean" ? result : null;
          } catch { return null; }
        }));
        const [write] = await pool.execute(`
          UPDATE Alerts SET analysis = ? WHERE alertId = ? AND email = ?
          AND JSON_UNQUOTE(JSON_EXTRACT(analysis, '$.analysisLeaseId')) = ?
        `, [JSON.stringify(analysis), alertId, email, claim.analysisLeaseId]);
        if (!write.affectedRows) return pending(res, alertId);
        await refreshAlerts();
      }

      const status = analysis.every(result => result == null) ? 502 : 200;
      res.status(status).json(await analysisResponse(claim.alertId, analysis));
    } catch (error) {
      console.error("Error al analizar la alerta:", error.code);
      res.status(500).json({ error: "No fue posible completar el análisis de la alerta." });
    }
  }

  return { active, analyze };
}

module.exports = { createAlertAnalysisHandlers, hasAnalysisLease };
