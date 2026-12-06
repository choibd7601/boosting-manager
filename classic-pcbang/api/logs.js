// GET /api/logs  최근 작업 기록 (최대 1,000건 보관)
const { guard, readLogs } = require("../lib/common");

module.exports = async (req, res) => {
  if (!guard(req, res)) return;
  try {
    res.status(200).json({ logs: await readLogs(Number((req.query && req.query.limit) || 300)) });
  } catch (e) {
    res.status(500).json({ error: "storage", detail: String(e.message || e) });
  }
};
