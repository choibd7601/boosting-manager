// 매일 01:00(한국 시간) Vercel Cron 이 부릅니다.
// AUTO_EXPIRE_STOP=1 일 때만, 만료일이 지난 활성 피어를 정지합니다.
const { readAllMeta, addLog, todayKST } = require("../lib/common");
const { allRouters, listPeers, setDisabled } = require("../lib/routeros");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: "unauthorized" });
  if (process.env.AUTO_EXPIRE_STOP !== "1") return res.status(200).json({ ok: true, skipped: "AUTO_EXPIRE_STOP is off" });
  const today = todayKST();
  const meta = await readAllMeta();
  const stopped = [];
  const failed = [];
  for (const r of allRouters()) {
    let peers = [];
    try { peers = await listPeers(r); } catch (e) { failed.push({ router: r.key, error: String(e.message || e) }); continue; }
    for (const p of peers) {
      const m = meta[`${r.key}:${p.name}`] || {};
      if (p.disabled || !m.expiresAt || m.expiresAt >= today) continue;
      try {
        await setDisabled(r, p.id, true);
        stopped.push(`${r.key}:${p.name}`);
        await addLog({ who: "자동 정지", router: r.key, peer: p.name, action: "disable", ok: true, reason: `만료 ${m.expiresAt}` });
      } catch (e) {
        failed.push({ router: r.key, peer: p.name, error: String(e.message || e) });
      }
    }
  }
  res.status(200).json({ ok: failed.length === 0, today, stopped, failed });
};
