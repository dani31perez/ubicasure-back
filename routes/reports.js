const express = require("express");
const router = express.Router();
const { poolPromise } = require("../config/dbConfig");
const {authenticateMember} = require("../middleware/jwt")
const { Firestore } = require("@google-cloud/firestore");
const { createChatService } = require("../utils/chatService");
const { createReportDetailHandlers } = require("../utils/reportLinks");
const db = new Firestore();

const { createStationReportHandlers } = require("../utils/stationReports");
const handlers = createStationReportHandlers({ poolPromise });
const details = createReportDetailHandlers({ poolPromise, chats: createChatService({ db, poolPromise }) });
router.get("/candidates", authenticateMember, handlers.candidates);
router.post("/", authenticateMember, handlers.create);
router.get("/:reportId/details", authenticateMember, details.details);
router.put("/:reportId/alert", authenticateMember, details.obsoleteLink);
router.post("/:reportId/conversation", authenticateMember, details.conversation);

router.get("/getByStation", authenticateMember, async (req, res) => {
  const { stationId } = req.member;

  try {
    const query = `
      SELECT r.*,
        (SELECT COUNT(*) FROM Alerts a WHERE a.combinedId = r.combinedId) AS alertCount,
        (SELECT COUNT(DISTINCT a.email) FROM Alerts a WHERE a.combinedId = r.combinedId) AS userCount
      FROM Reports r
      WHERE r.stationId = ?
      ORDER BY r.createdAt DESC, r.reportId DESC;
    `;

    const pool = await poolPromise;
    const [result] = await pool.execute(query, [stationId]);

    res.status(200).json(result.map(report => ({ ...report, stationName: req.member.station })));
  } catch (error) {
    console.error("Error al buscar reportes por estación:", error);
    res
      .status(500)
      .json({ error: "Error interno del servidor.", details: error.message });
  }
});

module.exports = router;
