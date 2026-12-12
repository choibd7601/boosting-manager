// 직원 출퇴근 · 경험치 · 급여 API
// 비밀번호 3가지 (버셀 환경변수)
//   (직원은 사장님이 등록한 각자의 아이디·비밀번호로 /work 에 로그인 → 출근·퇴근·경험치 입력만)
//   BOARD_PASSWORD : 현황판 비밀번호 (기존) → 근무 현황(예상 경험치) 보기만
//   ADMIN_PASSWORD : 사장님 전용 (/pay) → 시급·근태·급여·가불·목표 경험치
// 시간은 모두 서버 시각으로 찍습니다 (각 컴퓨터 시계가 틀려도 상관없음).
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const crypto = require("crypto");
const PW = { board: process.env.BOARD_PASSWORD, admin: process.env.ADMIN_PASSWORD };

const K = {
  managers: "gobap:staff",       // 현황판 '관리자 관리' 명단 (요청 담당자)
  staff: "gobap:workers",        // 작업 직원 명단 (/pay 직원 설정에서 등록)
  priv: "gobap:staffpriv",       // 직원코드·시급 (사장님만)
  open: "gobap:att:open",        // 지금 근무 중: 직원 id → { id, month }
  att: m => "gobap:att:" + m,    // 근무 기록 (월별)
  pay: m => "gobap:pay:" + m,    // 보너스·특템·가불 (월별)
  settle: "gobap:settle",        // 정산 지급 완료
  targets: "gobap:targets",      // 캐릭터별 목표 경험치
  sess: "gobap:work:sess",
  charlv: "gobap:charlv",        // 캐릭터별 마지막으로 알려진 레벨·경험치 { level, pct, at }
  wages: "gobap:wages",          // 전체 시급 { day, night } (한 필드 "all")       // 직원 로그인: 토큰 → { staffId, exp }
};
// 목표 경험치: 현황판 고객 카드에 넣은 목표(캐릭터 이름별) + 예전 방식 목록
async function allTargets() {
  const [cust, old] = await Promise.all([all("gobap:board"), all(K.targets)]);
  const map = {};
  // 목표 = 한 근무 동안 올릴 경험치 % (gain)
  for (const c of cust) {
    const gain = Number(c && c.targetGain);
    if (!c || !c.char || !(gain > 0)) continue;
    for (const ch of String(c.char).split(/[,/·\n]+/).map(x => x.trim()).filter(Boolean)) map[ch] = { char: ch, gain };
  }
  return Object.values(map);
}
const SESSION_MS = 16 * 3600e3;  // 로그인 유지 16시간 (한 근무 + 여유)
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString("hex");
const cleanId = s => String(s ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 20);
const pubPriv = p => { const { pwHash, salt, ...rest } = p; return { ...rest, hasPw: !!pwHash }; };

async function redis(cmd) {
  const r = await fetch(URL_, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
const parseFlat = flat => { const out = []; for (let i = 1; i < (flat || []).length; i += 2) { try { out.push(JSON.parse(flat[i])); } catch (e) {} } return out; };
const all = async key => parseFlat(await redis(["HGETALL", key]));
const one = async (key, field) => { const v = await redis(["HGET", key, field]); return v ? JSON.parse(v) : null; };
const put = (key, field, obj) => redis(["HSET", key, String(field), JSON.stringify(obj)]);
const del = (key, field) => redis(["HDEL", key, String(field)]);

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body || "{}");
  let s = "";
  for await (const c of req) s += c;
  return JSON.parse(s || "{}");
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- 베트남 시간 (근무시간 기준, UTC+7) ---------- */
const KST = 7 * 3600e3;
const ymd = t => new Date(t + KST).toISOString().slice(0, 10);
const kstHour = t => new Date(t + KST).getUTCHours();
// 출근 시각 → 주간/야간, 근무일. 04~15시 출근 = 주간, 그 외 = 야간(00~03시 출근은 전날 야간)
function shiftOf(t) {
  const h = kstHour(t);
  if (h >= 4 && h < 16) return { shift: "day", workDate: ymd(t) };
  return { shift: "night", workDate: h < 4 ? ymd(t - 864e5) : ymd(t) };
}
const num = v => { const n = Number(String(v ?? "").replace(/[^\d.-]/g, "")); return isFinite(n) ? n : 0; };
const clean = s => String(s ?? "").trim().slice(0, 40);

/* ---------- 직원 ---------- */
async function findWho(body) {
  if (body.staffId) {
    const id = clean(body.staffId);
    const [s, p] = await Promise.all([one(K.staff, id), one(K.priv, id)]);
    if (!s || (p && p.active === false)) return null;
    return { id, name: s.name, priv: p || { id, wageDay: 0, wageNight: 0 } };
  }
  return null;
}
async function openOf(staffId) {
  const o = await one(K.open, staffId);
  if (!o) return null;
  const a = await one(K.att(o.month), o.id);
  if (!a || a.out) { await del(K.open, staffId); return null; }
  return a;
}
async function lastChars(staffId) {
  // 지난 근무에서 쓴 캐릭터 이름 (이번 달 → 지난 달)
  const now = Date.now();
  for (const m of [ymd(now).slice(0, 7), ymd(now - 20 * 864e5).slice(0, 7)]) {
    const list = (await all(K.att(m))).filter(a => a.staffId === staffId && a.chars && a.chars.length).sort((a, b) => b.in - a.in);
    if (list.length) return list[0].chars;
  }
  return [];
}
async function staffState(who) {
  const [att, targets] = await Promise.all([openOf(who.id), allTargets()]);
  if (att) delete att.wage;
  return { staff: { id: who.id, name: who.name }, att, chars: att ? att.chars : await lastChars(who.id), targets, now: Date.now() };
}
function cleanPcOf(o) {
  const out = {};
  if (o && typeof o === "object") for (const k of Object.keys(o).slice(0, 12)) out[clean(k)] = clean(o[k]).slice(0, 12);
  return out;
}
// 경험치 %만 받아서 레벨을 계산: 직전보다 50% 넘게 줄면 레벨업(+1), 조금 줄면 사망 등 경험치 손실로 봄
const LEVELUP_DROP = 50;
async function knownLevel(char) {
  const [cl, cust] = await Promise.all([one(K.charlv, char), all("gobap:board")]);
  let best = cl && cl.level ? cl : null;
  for (const c of cust) {
    if (!c || !Number(c.curLv)) continue;
    if (!String(c.char || "").split(/[,/·\n]+/).map(x => x.trim()).includes(char)) continue;
    const at = Number(c.curLvAt) || 0;
    if (!best || at > (best.at || 0)) best = { level: Math.round(Number(c.curLv)), pct: null, at };
  }
  return best;
}
async function applyEntries(att, entries, at) {
  const out = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const char = clean(raw.char), pct = Math.min(100, Math.max(0, num(raw.pct)));
    if (!char || raw.pct === "" || raw.pct == null) continue;
    const prev = [...(att.exp || []), ...out].filter(e => e.char === char).pop();
    let level, rel;
    if (prev) { level = prev.level + (prev.pct - pct > LEVELUP_DROP ? 1 : 0); rel = !!prev.rel; }
    else {
      const k = await knownLevel(char);
      if (k) { level = k.level + (k.pct != null && k.pct - pct > LEVELUP_DROP ? 1 : 0); rel = false; }
      else { level = 0; rel = true; }   // 레벨을 모르면 레벨업 횟수만 셈
    }
    const e = { char, level, pct, at };
    if (rel) e.rel = true; else await put(K.charlv, char, { level, pct, at });
    out.push(e);
  }
  return out;
}
const cleanAdena = o => { const r = {}; if (o && typeof o === "object") for (const k of Object.keys(o).slice(0, 12)) { const v = String(o[k] ?? "").replace(/[^\d]/g, ""); if (v) r[clean(k)] = Number(v); } return r; };

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const missing = [];
  if (!URL_ || !TOKEN) missing.push("Redis");
  if (!PW.admin) missing.push("ADMIN_PASSWORD");
  if (missing.length) return res.status(501).json({ error: "not_configured", missing });

  const h = req.headers;
  const op = (req.query && req.query.op) || "";
  try {
    const body = req.method === "POST" ? await readBody(req) : {};
    const now = Date.now();

    /* ===== 직원 로그인 (아이디·비밀번호) ===== */
    if (op === "signin") {
      const loginId = cleanId(body.loginId);
      if (!loginId || !body.password) return res.status(401).json({ error: "wrong_login" });
      const failKey = "gobap:work:fail:" + loginId;
      const fails = Number(await redis(["GET", failKey])) || 0;
      if (fails >= 10) return res.status(429).json({ error: "too_many" });
      const p = (await all(K.priv)).find(x => x.loginId === loginId && x.active !== false);
      if (!p || !p.pwHash || hashPw(body.password, p.salt) !== p.pwHash) {
        await redis(["INCR", failKey]); await redis(["EXPIRE", failKey, 600]);
        return res.status(401).json({ error: "wrong_login" });
      }
      await redis(["DEL", failKey]);
      const token = crypto.randomBytes(24).toString("hex");
      await put(K.sess, token, { staffId: p.id, exp: now + SESSION_MS });
      // 만료된 로그인 정리
      const flat = (await redis(["HGETALL", K.sess])) || [];
      for (let i = 0; i < flat.length; i += 2) { try { if (JSON.parse(flat[i + 1]).exp < now) await del(K.sess, flat[i]); } catch (e) {} }
      return res.status(200).json({ token, now });
    }
    if (op === "signout") {
      if (h["x-work-token"]) await del(K.sess, String(h["x-work-token"]));
      return res.status(200).json({ ok: true });
    }

    let role = h["x-admin-key"] && h["x-admin-key"] === PW.admin ? "admin"
      : h["x-board-key"] && PW.board && h["x-board-key"] === PW.board ? "board" : "";
    let sessStaff = null;
    if (!role && h["x-work-token"]) {
      const sv = await one(K.sess, String(h["x-work-token"]));
      if (sv && sv.exp > now) { role = "staff"; sessStaff = sv.staffId; }
    }
    if (!role) return res.status(401).json({ error: "wrong_password" });

    /* ===== 근무 현황 (현황판·관리) ===== */
    if (op === "live") {
      const [open, targets] = await Promise.all([all(K.open), allTargets()]);
      const atts = (await Promise.all(open.map(o => one(K.att(o.month), o.id)))).filter(a => a && !a.out);
      // 오늘(지난 14시간) 퇴근한 기록도 결과 비교용으로
      const months = [...new Set([ymd(now).slice(0, 7), ymd(now - 864e5).slice(0, 7)])];
      const done = (await Promise.all(months.map(m => all(K.att(m))))).flat().filter(a => a.out && now - a.out < 14 * 3600e3);
      const strip = a => { const { wage, ...rest } = a; return role === "admin" ? a : rest; };
      const lf = (await redis(["HGETALL", K.charlv])) || [], levels = {};
      for (let i = 0; i < lf.length; i += 2) { try { levels[lf[i]] = JSON.parse(lf[i + 1]); } catch (e) {} }
      return res.status(200).json({ live: atts.map(strip), done: done.map(strip), targets, levels, now });
    }

    /* ===== 직원페이지 ===== */
    // 직원 이름 목록 (시급 없이) + 지금 근무 중인지
    if (op === "roster" && role === "admin") {
      const [staff, priv, open] = await Promise.all([all(K.staff), all(K.priv), redis(["HGETALL", K.open])]);
      const off = new Set(priv.filter(p => p.active === false).map(p => p.id));
      const working = new Set((open || []).filter((_, i) => i % 2 === 0));
      return res.status(200).json({ staff: staff.filter(m => !off.has(m.id)).map(m => ({ id: m.id, name: m.name, shift: m.shift, working: working.has(m.id) })), now });
    }
    // 현황판 고객의 컴퓨터 번호 → 캐릭터 이름 (결제·연락처 등은 보내지 않음)
    if (op === "pcs" && (role === "staff" || role === "admin")) {
      const list = await all("gobap:board");
      return res.status(200).json({ pcs: list.filter(c => c && c.no && c.char).map(c => ({ no: c.no, section: c.section === "normal" ? "normal" : "ats", char: c.char, server: c.server || "" })), now });
    }
    if (role === "staff" || (role === "admin" && ["login", "in", "exp", "out"].includes(op))) {
      if (!["login", "in", "exp", "out"].includes(op)) return res.status(403).json({ error: "forbidden" });
      const who = await findWho(role === "staff" ? { staffId: sessStaff } : body);
      if (!who) return res.status(404).json({ error: "no_staff" });

      if (op === "login") return res.status(200).json(await staffState(who));

      if (op === "in") {
        let att = await openOf(who.id);
        if (!att) {
          const { shift, workDate } = shiftOf(now);
          const chars = (Array.isArray(body.chars) ? body.chars : []).map(clean).filter(Boolean).slice(0, 12);
          att = {
            id: uid(), staffId: who.id, name: who.name, workDate, shift, in: now, out: null,
            pc: clean(body.pc), wage: num(((await one(K.wages, "all")) || {})[shift]),
            chars, exp: [], ext: false, edited: false, pcOf: cleanPcOf(body.pcOf), adena: {},
          };
          att.exp = await applyEntries(att, body.entries, now);
          for (const [k, v] of Object.entries(cleanAdena(body.adena))) att.adena[k] = { start: v };
          att.chars = [...new Set([...att.chars, ...att.exp.map(e => e.char)])];
          const month = workDate.slice(0, 7);
          await Promise.all([put(K.att(month), att.id, att), put(K.open, who.id, { id: att.id, month })]);
        }
        return res.status(200).json(await staffState(who));
      }

      const att = await openOf(who.id);
      if (!att) return res.status(409).json({ error: "not_working" });
      const ent = await applyEntries(att, body.entries, now);
      att.adena = att.adena || {};
      for (const [k, v] of Object.entries(cleanAdena(body.adena))) if (!att.adena[k] || att.adena[k].start == null) att.adena[k] = { ...(att.adena[k] || {}), start: v };
      if (op === "out") for (const [k, v] of Object.entries(cleanAdena(body.adenaEnd))) att.adena[k] = { ...(att.adena[k] || {}), end: v };
      att.exp = (att.exp || []).concat(ent);
      att.chars = [...new Set([...(att.chars || []), ...ent.map(e => e.char)])];
      if (body.pcOf) att.pcOf = { ...(att.pcOf || {}), ...cleanPcOf(body.pcOf) };
      if (Array.isArray(body.chars)) att.chars = [...new Set([...body.chars.map(clean).filter(Boolean), ...ent.map(e => e.char)])].slice(0, 12);
      const month = att.workDate.slice(0, 7);
      if (op === "out") {
        att.out = now;
        await Promise.all([put(K.att(month), att.id, att), del(K.open, who.id)]);
      } else {
        await put(K.att(month), att.id, att);
      }
      return res.status(200).json(op === "out" ? { ...(await staffState(who)), closed: att } : await staffState(who));
    }

    if (role !== "admin") return res.status(403).json({ error: "forbidden" });

    /* ===== 사장님 (급여·근태) ===== */
    if (op === "admin") {
      // 예전에 현황판 명단으로 만든 직원 계정이 있으면 작업 직원 명단으로 옮김 (한 번만)
      if (!(await all(K.staff)).length) {
        for (const p of await all(K.priv)) {
          const m = await one(K.managers, p.id);
          if (m && p.loginId) await put(K.staff, p.id, { id: p.id, name: m.name, shift: m.shift || "day" });
        }
      }
      const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : ymd(now).slice(0, 7);
      const [staff, priv, att, pay, settle, targets, open, wages] = await Promise.all([
        all(K.staff), all(K.priv).then(l => l.map(pubPriv)), all(K.att(month)), all(K.pay(month)), all(K.settle), allTargets(), all(K.open), one(K.wages, "all"),
      ]);
      return res.status(200).json({ month, staff, priv, att, pay, settle, targets, open, wages: wages || { day: 0, night: 0 }, now });
    }
    // 전체 주간·야간 시급. applyFrom(YYYY-MM-DD)을 주면 그날 이후 근무 중 지급 완료되지 않은 기록에도 새 시급 적용
    if (op === "wages") {
      const w = { day: num(body.day), night: num(body.night), at: now };
      await put(K.wages, "all", w);
      let changed = 0;
      if (/^\d{4}-\d{2}-\d{2}$/.test(body.applyFrom || "")) {
        const paid = new Set((await all(K.settle)).map(x => x.key));
        const months = [...new Set([body.applyFrom.slice(0, 7), ymd(now).slice(0, 7)])];
        for (const m of months) for (const a of await all(K.att(m))) {
          if (a.workDate < body.applyFrom) continue;
          const d = +a.workDate.slice(8), pk = `${a.workDate.slice(0, 7)}-${d <= 15 ? 1 : 2}|${a.staffId}`;
          if (paid.has(pk)) continue;
          const nw = a.shift === "night" ? w.night : w.day;
          if (a.wage !== nw) { a.wage = nw; await put(K.att(m), a.id, a); changed++; }
        }
      }
      return res.status(200).json({ ok: true, wages: w, changed });
    }
    if (op === "priv") {
      const id = clean(body.id);
      if (!id) return res.status(400).json({ error: "id" });
      const list = await all(K.priv);
      const prev = list.find(x => x.id === id) || {};
      const p = { ...prev, id, loginId: cleanId(body.loginId), active: body.active !== false };
      delete p.code;
      if (p.loginId && list.some(x => x.loginId === p.loginId && x.id !== id)) return res.status(409).json({ error: "dup_login" });
      if (body.password) {
        if (String(body.password).length < 4) return res.status(400).json({ error: "short_pw" });
        p.salt = crypto.randomBytes(12).toString("hex");
        p.pwHash = hashPw(body.password, p.salt);
        // 비밀번호를 바꾸면 그 직원의 기존 로그인은 끊음
        const flat = (await redis(["HGETALL", K.sess])) || [];
        for (let i = 0; i < flat.length; i += 2) { try { if (JSON.parse(flat[i + 1]).staffId === id) await del(K.sess, flat[i]); } catch (e) {} }
      }
      await put(K.priv, id, p);
      return res.status(200).json({ ok: true, priv: pubPriv(p) });
    }
    if (op === "staff") {
      const m = { id: clean(body.id) || uid(), name: clean(body.name).slice(0, 20), shift: ["day", "night", "all"].includes(body.shift) ? body.shift : "day" };
      if (!m.name) return res.status(400).json({ error: "name" });
      const prev = await one(K.staff, m.id);
      await put(K.staff, m.id, { ...(prev || {}), ...m });
      return res.status(200).json({ ok: true, staff: m });
    }
    if (op === "staffdel") {
      const id = clean(body.id);
      await Promise.all([del(K.staff, id), del(K.priv, id), del(K.open, id)]);
      return res.status(200).json({ ok: true });
    }
    if (op === "att") {
      const a = body.att || {};
      if (!a.id || !a.staffId || !/^\d{4}-\d{2}-\d{2}$/.test(a.workDate || "")) return res.status(400).json({ error: "att" });
      a.edited = true;
      const month = a.workDate.slice(0, 7);
      if (body.prevMonth && body.prevMonth !== month) await del(K.att(body.prevMonth), a.id);
      await put(K.att(month), a.id, a);
      const o = await one(K.open, a.staffId);
      if (!a.out) await put(K.open, a.staffId, { id: a.id, month });
      else if (o && o.id === a.id) await del(K.open, a.staffId);
      return res.status(200).json({ ok: true });
    }
    if (op === "attdel") {
      await del(K.att(body.month), body.id);
      const o = await one(K.open, body.staffId || "");
      if (o && o.id === body.id) await del(K.open, body.staffId);
      return res.status(200).json({ ok: true });
    }
    if (op === "pay") {
      const p = body.pay || {};
      if (!p.staffId || !/^\d{4}-\d{2}-\d{2}$/.test(p.date || "") || !["bonus", "item", "advance"].includes(p.type)) return res.status(400).json({ error: "pay" });
      p.id = p.id || uid(); p.amount = num(p.amount); p.memo = String(p.memo || "").slice(0, 100);
      await put(K.pay(p.date.slice(0, 7)), p.id, p);
      return res.status(200).json({ ok: true, pay: p });
    }
    if (op === "paydel") { await del(K.pay(body.month), body.id); return res.status(200).json({ ok: true }); }
    if (op === "settle") {
      const s = { key: clean(body.key), paid: !!body.paid, total: num(body.total), at: now };
      if (!s.key) return res.status(400).json({ error: "key" });
      if (s.paid) await put(K.settle, s.key, s); else await del(K.settle, s.key);
      return res.status(200).json({ ok: true });
    }
    if (op === "target") {
      const t = { char: clean(body.char), level: Math.round(num(body.level)), pct: Math.min(100, Math.max(0, num(body.pct))) };
      if (!t.char) return res.status(400).json({ error: "char" });
      if (!t.level) await del(K.targets, t.char); else await put(K.targets, t.char, t);
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: "op" });
  } catch (e) {
    return res.status(500).json({ error: "storage", detail: String(e.message || e) });
  }
};
