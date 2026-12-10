function createAlertNotifier({ sendPush, sendTelegram, sendSms, logger = entry => console.log(JSON.stringify(entry)) }) {
  return async function sendAlertNotifications(level, members, alertData) {
    if (level === 0 || !members.length) return [];
    const channels = [{ name: "push", send: sendPush }];
    if (level >= 2) channels.push({ name: "telegram", send: sendTelegram });
    if (level >= 3) channels.push({ name: "sms", send: sendSms });
    const results = await Promise.allSettled(channels.map(async channel => {
      const value = await channel.send(members, { ...alertData, level });
      if (channel.name === "push" && value?.status !== "accepted") {
        throw Object.assign(new Error("FCM no aceptó todos los avisos."), { code: value?.errors?.[0]?.code ?? "push/no_registered_token" });
      }
      if (Array.isArray(value) && value.some(r => r.status === "rejected")) {
        throw Object.assign(new Error("El canal rechazó algunos avisos."), { code: "notification/partial-failure" });
      }
      return value;
    }));
    results.forEach((result, index) => logger({ severity: result.status === "rejected" ? "WARNING" : "INFO",
      event: "alert.notification.channel", channel: channels[index].name, alertId: alertData.alertId ?? null,
      combinedId: alertData.combinedId ?? null, level, status: result.status,
      code: result.status === "rejected" ? result.reason?.code ?? "notification/send-failed" : null }));
    return results;
  };
}
module.exports = { createAlertNotifier };
