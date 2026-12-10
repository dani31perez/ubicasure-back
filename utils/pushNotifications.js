const { createHash } = require("node:crypto");
const invalidTokenCodes = new Set(["messaging/registration-token-not-registered", "messaging/invalid-registration-token"]);
const errorCode = error => typeof error?.code === "string" && /^[a-zA-Z0-9_/-]{1,100}$/.test(error.code) ? error.code : "messaging/unknown-error";
const tokenHash = token => createHash("sha256").update(token).digest("hex").slice(0, 12);
const logJson = entry => console.log(JSON.stringify(entry));
function safeMessage(error, tokens) {
  let message = typeof error?.message === "string" ? error.message : "FCM no devolvió un detalle del error.";
  for (const token of tokens) message = message.split(token).join("[token oculto]");
  return message.slice(0, 1000);
}

function createPushSender({ getMessaging, removeToken = async () => {}, logger = logJson }) {
  return async function sendPush(members, alertData = {}, { test = false } = {}) {
    const destinations = new Map();
    let missingTokenCount = 0;
    for (const member of members) {
      const token = typeof member.fcmToken === "string" ? member.fcmToken.trim() : "";
      if (!token) { missingTokenCount++; continue; }
      if (!destinations.has(token)) destinations.set(token, []);
      destinations.get(token).push(member);
    }
    const tokens = [...destinations.keys()];
    const errors = new Map();
    let successCount = 0, failureCount = 0, cleanupFailures = 0;
    let projectId = null;
    const recordError = (code, count = 1) => errors.set(code, (errors.get(code) ?? 0) + count);
    const data = { kind: test ? "push_test" : "station_alert" };
    for (const name of test ? ["testId"] : ["alertId", "combinedId", "latitude", "longitude", "level"]) {
      if (alertData[name] != null) data[name] = String(alertData[name]);
    }
    for (let start = 0; start < tokens.length; start += 500) {
      const batch = tokens.slice(start, start + 500);
      try {
        const messaging = getMessaging();
        projectId = messaging.app?.options?.projectId ?? projectId;
        const response = await messaging.sendEachForMulticast({
          tokens: batch,
          notification: { title: test ? "Prueba de avisos Ubicasure" : "Alerta cercana",
            body: test ? "Este teléfono puede recibir avisos de la estación." : "Se ha detectado una alerta cerca de tu estación." },
          data,
          android: { priority: "high", notification: { channelId: "ubicasure_alerts", sound: "default", icon: "ic_notification_alert" } },
        });
        for (let i = 0; i < batch.length; i++) {
          const result = response.responses?.[i];
          if (result?.success) { successCount++; continue; }
          failureCount++;
          const code = result ? errorCode(result.error) : "messaging/invalid-response";
          recordError(code);
          logger({ severity: "WARNING", event: "push.token.rejected", alertId: alertData.alertId ?? null,
            test, tokenHash: tokenHash(batch[i]), code, message: safeMessage(result?.error, [batch[i]]) });
          if (invalidTokenCodes.has(code)) {
            for (const member of destinations.get(batch[i])) {
              try { await removeToken(member, batch[i]); }
              catch (error) {
                cleanupFailures++;
                logger({ severity: "WARNING", event: "push.token.cleanup_failed", code: errorCode(error), tokenHash: tokenHash(batch[i]) });
              }
            }
          }
        }
      } catch (error) {
        failureCount += batch.length;
        recordError(errorCode(error), batch.length);
        logger({ severity: "ERROR", event: "push.batch.rejected", test, alertId: alertData.alertId ?? null,
          tokenCount: batch.length, code: errorCode(error), message: safeMessage(error, batch) });
      }
    }
    const status = !tokens.length ? "no_tokens" : failureCount || missingTokenCount ? (successCount ? "partial" : "failed") : "accepted";
    const result = { status, memberCount: members.length, tokenCount: tokens.length, missingTokenCount,
      successCount, failureCount, cleanupFailures, errors: [...errors].map(([code, count]) => ({ code, count })) };
    logger({ severity: status === "accepted" ? "INFO" : "WARNING", event: "push.send.result", test,
      alertId: alertData.alertId ?? null, combinedId: alertData.combinedId ?? null, level: alertData.level ?? null,
      projectId, ...result });
    return result;
  };
}
module.exports = { createPushSender, errorCode, tokenHash };
