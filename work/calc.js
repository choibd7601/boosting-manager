// 근무시간 · 일당 · 예상 경험치 계산 (직원페이지 · 관리페이지 · 현황판이 같이 씀)
(function (g) {
  "use strict";
  // 근무시간은 베트남 시간(UTC+7) 기준. 컴퓨터 시계(한국 시간)는 쓰지 않고 서버 시각만 씀
  const KST = 7 * 3600e3, KR = 9 * 3600e3, H = 3600e3, M = 60e3;
  const SHIFTS = {
    day:   { name: "주간", start: 7 * 60,  end: 18 * 60 + 30 },        // 07:00 ~ 18:30
    night: { name: "야간", start: 19 * 60, end: 24 * 60 + 6 * 60 + 30 }, // 19:00 ~ 다음날 06:30
  };
  const LUNCH = 30;           // 점심 30분 (근무 6시간 넘으면 뺌)
  const EXP_EVERY = 60;       // 경험치 입력 간격(분)

  // "2026-12-12" + 분 → 그 베트남 시각의 타임스탬프
  const at = (workDate, minutes) => Date.parse(workDate + "T00:00:00+07:00") + minutes * M;
  function schedule(a) {
    const s = SHIFTS[a.shift] || SHIFTS.day;
    return { start: at(a.workDate, s.start), end: at(a.workDate, s.end) };
  }
  // 인정 근무시간(분): 일찍 와도 예정 출근부터, 예정 퇴근 넘은 시간은 '연장 인정'일 때만, 점심 30분 제외
  function minutes(a, now) {
    if (a.mins != null && a.mins !== "") return Number(a.mins);       // 관리자가 직접 넣은 시간
    const sc = schedule(a);
    const out = a.out || now;
    if (!out) return 0;
    const s = Math.max(a.in, sc.start);
    const e = a.ext ? out : Math.min(out, sc.end);
    let m = Math.max(0, Math.floor((e - s) / M));
    if (m > 6 * 60) m -= LUNCH;
    return m;
  }
  const late = a => Math.max(0, Math.floor((a.in - schedule(a).start) / M));
  const early = a => a.out ? Math.max(0, Math.floor((schedule(a).end - a.out) / M)) : 0;
  const daily = (a, wage) => Math.round(minutes(a) / 60 * (wage != null ? wage : (a.wage || 0)) / 10) * 10;

  // 정산 기간: 1~15일 → 15일 지급, 16일~말일 → 30일(2월은 말일) 지급
  function period(workDate) {
    const [y, m, d] = workDate.split("-").map(Number);
    const half = d <= 15 ? 1 : 2;
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mm = String(m).padStart(2, "0");
    return {
      key: `${y}-${mm}-${half}`, half, month: `${y}-${mm}`,
      from: `${y}-${mm}-${half === 1 ? "01" : "16"}`, to: `${y}-${mm}-${half === 1 ? "15" : String(last)}`,
      payday: `${y}-${mm}-${half === 1 ? "15" : String(Math.min(30, last))}`,
    };
  }

  /* ---------- 경험치 ---------- */
  const val = e => e.level + e.pct / 100;                  // 51레벨 62.5% → 51.625
  // rel = 레벨을 모를 때 (레벨 자리는 레벨업 횟수)
  const fmtExp = (v, rel) => {
    if (v == null || !isFinite(v)) return "-";
    const lv = Math.floor(v + 1e-9), pc = ((v - lv) * 100).toFixed(2) + "%";
    return rel ? pc + (lv > 0 ? ` (+${lv}레벨)` : "") : `${lv}Lv ${pc}`;
  };
  // 목표 경험치 = 한 근무 동안 올릴 % (예: 30 → 30%)
  const gainOf = (p, key = "pred") => p && p[key] != null && p.start != null ? (p[key] - p.start) * 100 : null;
  const pctTxt = n => n == null || !isFinite(n) ? "-" : (n >= 0 ? "+" : "") + n.toFixed(2) + "%";
  const fmtEntry = e => e.rel ? `${e.pct}%${e.level ? ` (+${e.level}레벨)` : ""}` : `${e.level}Lv ${e.pct}%`;
  // 한 캐릭터의 진행: 현재값, 시간당 증가, 퇴근 시 예상
  function predict(a, char, now) {
    const list = (a.exp || []).filter(e => e.char === char).sort((x, y) => x.at - y.at);
    if (!list.length) return { char, cur: null, rate: null, pred: null, last: null, first: null, rel: false };
    const last = list[list.length - 1], first = list[0];
    // 최근 3시간 평균 (기록이 부족하면 처음부터)
    const ref = list.filter(e => last.at - e.at >= 3 * H).pop() || first;
    const hrs = (last.at - ref.at) / H;
    const rate = hrs >= 0.25 ? (val(last) - val(ref)) / hrs : null;
    const end = a.out || schedule(a).end;
    const pred = rate != null ? val(last) + rate * Math.max(0, (end - last.at) / H) : null;
    return { char, cur: val(last), start: val(first), rate, pred, last: last.at, first: first.at, rel: !!last.rel };
  }
  // 마지막 입력 후 지난 분 (캐릭터 중 가장 오래된 것 기준). 입력이 없으면 출근부터
  function overdue(a, now) {
    if (!a || a.out) return 0;
    // 입력한 적 있는 캐릭터 중 가장 오래 입력 안 한 것 기준 (새로 추가한 캐릭터는 제외)
    const last = {};
    for (const e of a.exp || []) last[e.char] = Math.max(last[e.char] || 0, e.at);
    const ts = Object.values(last);
    const lastAt = ts.length ? Math.min(...ts) : a.in;
    return Math.max(0, Math.floor((now - lastAt) / M));
  }

  // 캐릭터 하나의 마지막 입력 후 지난 분 (입력이 없으면 출근부터)
  function lateOf(a, char, now) {
    const ts = (a.exp || []).filter(e => e.char === char).map(e => e.at);
    return Math.max(0, Math.floor((now - (ts.length ? Math.max(...ts) : a.in)) / M));
  }

  /* ---------- 표시 ---------- */
  const hm = t => t ? new Date(t + KST).toISOString().slice(11, 16) : "--:--";
  const hmKR = t => t ? new Date(t + KR).toISOString().slice(11, 16) : "--:--";
  const mdhm = t => t ? new Date(t + KST).toISOString().slice(5, 16).replace("-", ".").replace("T", " ") : "-";
  const dur = m => `${Math.floor(m / 60)}시간${m % 60 ? " " + (m % 60) + "분" : ""}`;
  const rateTxt = r => r == null ? "" : "시간당 " + (r >= 0 ? "+" : "") + (r * 100).toFixed(2) + "%";
  const won = n => (Number(n) || 0).toLocaleString("ko-KR") + "원";

  g.Work = { hmKR, TZ: KST, SHIFTS, LUNCH, EXP_EVERY, schedule, minutes, late, early, daily, period, val, fmtExp, fmtEntry, gainOf, pctTxt, predict, overdue, lateOf, hm, mdhm, dur, won, rateTxt };
})(window);
