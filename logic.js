/* Shift, pay and overtime-rule logic. No screen code in here. */
(function (root) {
  const TYPES = ['APP Fraud', 'Protect L10', 'Account Takeovers', 'Card Fraud', 'Risk Beneficiary'];
  const RATES = [1, 1.5, 2, 3];
  const SHIFTS = { 1: { start: 1020, end: 1530 }, 2: { start: 1260, end: 1770 } }; // minutes from 00:00 of shift date
  const FIRST_DATE = '2027-01-01'; // nothing is tracked before this
  const MAX_WEEK = 16 * 60, MIN_GAP = 11 * 60, MAX_RUN = 6;
  // Week shapes, Monday first. Each rotation is the same cycle starting at a different week.
  const WEEKS = [[1,1,1,1,1,0,0], [1,1,1,1,1,0,0], [1,1,1,0,1,1,1], [1,0,1,1,1,0,0]];

  const dayNum = iso => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
  const isoOf = n => new Date(n * 864e5).toISOString().slice(0, 10);
  const weekStart = n => n - (((n + 3) % 7) + 7) % 7;
  const hhmm = m => { m = ((m % 1440) + 1440) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };

  function isRostered(s, n) {
    if (!s.startDate) return false;
    const start = dayNum(s.startDate);
    if (n < start) return false;
    const wk = Math.round((weekStart(n) - weekStart(start)) / 7);
    return !!WEEKS[(s.rotation - 1 + wk) % 4][n - weekStart(n)];
  }

  // The scheduled shift on day n, with the worked parts left after any annual leave.
  function shiftOn(data, n) {
    const s = data.settings;
    if (!isRostered(s, n)) return null;
    const p = SHIFTS[s.pattern], base = n * 1440;
    const start = base + p.start, end = base + p.end;
    const lv = data.leave[isoOf(n)];
    let leave = null, worked = [[start, end]];
    if (lv) {
      leave = { from: start + lv.from, to: start + lv.to, hours: lv.hours };
      worked = [[start, leave.from], [leave.to, end]].filter(x => x[1] > x[0]);
      if (lv.hours >= s.shiftHours) worked = [];
    }
    return { n, start, end, leave, worked };
  }

  const otSpan = o => { const base = dayNum(o.date) * 1440; return [base + o.start, base + o.end]; };
  const otPaidMins = o => Math.max(0, o.end - o.start - o.brk);
  const otPay = o => otPaidMins(o) / 60 * o.hourly * o.rate;

  // Paid OT minutes and pay split by calendar day, so month/week/year cut off at midnight.
  function otByDay(o) {
    const [a, b] = otSpan(o), f = otPaidMins(o) / (b - a), out = [];
    for (let d = Math.floor(a / 1440); d * 1440 < b; d++) {
      const mins = (Math.min(b, (d + 1) * 1440) - Math.max(a, d * 1440)) * f;
      out.push({ n: d, mins, pay: mins / 60 * o.hourly * o.rate });
    }
    return out;
  }

  // First day shown and counted: the schedule start date, never earlier than FIRST_DATE.
  const firstDay = s => dayNum(s.startDate > FIRST_DATE ? s.startDate : FIRST_DATE);
  const liveOt = data => data.ot.filter(o => dayNum(o.date) >= firstDay(data.settings));

  function violations(data) {
    const out = [], ots = liveOt(data).sort((a, b) => otSpan(a)[0] - otSpan(b)[0]);
    const add = (key, rule, msg, days) => out.push({ key, rule, msg, days });
    const fmtDay = n => new Date(n * 864e5).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

    // Overlaps: with leave (rule 2), with the rostered shift, or with other overtime.
    ots.forEach((o, i) => {
      const [a, b] = otSpan(o), d = dayNum(o.date);
      for (let n = d - 1; n <= d + 2; n++) {
        const sh = shiftOn(data, n);
        if (!sh || b <= sh.start || a >= sh.end) continue;
        if (sh.leave && a < sh.leave.to && b > sh.leave.from)
          add(`l:${o.id}:${n}`, 2, 'No overtime during your scheduled hours while on annual leave.', [d]);
        if (sh.worked.some(w => a < w[1] && b > w[0]))
          add(`s:${o.id}:${n}`, 0, `This overlaps your scheduled shift (${hhmm(sh.start)}–${hhmm(sh.end)}).`, [d]);
      }
      ots.slice(i + 1).forEach(p => {
        const [c, e] = otSpan(p);
        if (a < e && b > c) add(`x:${o.id}:${p.id}`, 0, 'This overlaps other overtime you have entered.', [d, dayNum(p.date)]);
      });
    });

    // Rule 1: 16 hours per Monday–Sunday week.
    const weeks = {};
    ots.forEach(o => otByDay(o).forEach(x => { const w = weekStart(x.n); weeks[w] = (weeks[w] || 0) + x.mins; }));
    Object.entries(weeks).forEach(([w, mins]) => {
      if (mins > MAX_WEEK + 0.01) {
        const days = [...Array(7)].map((_, i) => +w + i);
        add(`w:${w}:${Math.round(mins)}`, 1, `Maximum 16 hours per week. Week of ${fmtDay(+w)} would be ${+(mins / 60).toFixed(2)} hours.`, days);
      }
    });

    // Rule 3: 11 hours between overtime ending and the next scheduled shift.
    // Overtime that runs straight into or out of a shift counts as one continuous block.
    ots.forEach(o => {
      let [a, b] = otSpan(o);
      const d = dayNum(o.date);
      const pieces = ots.map(p => ({ s: otSpan(p)[0], e: otSpan(p)[1] }));
      for (let n = d - 2; n <= d + 3; n++) {
        const sh = shiftOn(data, n);
        if (sh) sh.worked.forEach(w => pieces.push({ s: w[0], e: w[1], n }));
      }
      let shiftDay = -Infinity, grew = true;
      while (grew) {
        grew = false;
        pieces.forEach(p => {
          if (p.used || p.s > b || p.e < a) return;
          p.used = true; grew = true;
          a = Math.min(a, p.s); b = Math.max(b, p.e);
          if (p.n !== undefined) shiftDay = Math.max(shiftDay, p.n);
        });
      }
      let next = null;
      for (let n = d - 1; n <= d + 4 && next === null; n++) {
        if (n <= shiftDay) continue;
        const sh = shiftOn(data, n);
        const w = sh && sh.worked.find(x => x[0] >= b);
        if (w) next = w[0];
      }
      if (next !== null && next - b < MIN_GAP)
        add(`g:${o.id}:${next}`, 3, `You need 11 hours between finishing overtime and your next shift. This leaves ${+((next - b) / 60).toFixed(2)} hours before ${hhmm(next)} on ${fmtDay(Math.floor(next / 1440))}.`, [d]);
    });

    // Rule 4: no more than 6 days in a row (fully booked leave days don't count).
    const otDays = new Set(ots.map(o => dayNum(o.date)));
    const works = n => otDays.has(n) || !!(shiftOn(data, n) || { worked: [] }).worked.length;
    const seen = new Set();
    otDays.forEach(d => {
      let a = d, b = d;
      while (works(a - 1) && d - a < 60) a--;
      while (works(b + 1) && b - d < 60) b++;
      const len = b - a + 1;
      if (len > MAX_RUN && !seen.has(a)) {
        seen.add(a);
        add(`r:${a}:${len}`, 4, `Maximum 6 days in a row. This would make ${len} (${fmtDay(a)} to ${fmtDay(b)}).`, [...Array(len)].map((_, i) => a + i));
      }
    });
    return out;
  }

  // Problems that a proposed change would introduce.
  function newViolations(before, after) {
    const had = new Set(violations(before).map(v => v.key));
    return violations(after).filter(v => !had.has(v.key));
  }

  // Totals for days a..b inclusive.
  function totals(data, a, b) {
    let otMins = 0, pay = 0, rostered = 0;
    liveOt(data).forEach(o => otByDay(o).forEach(x => { if (x.n >= a && x.n <= b) { otMins += x.mins; pay += x.pay; } }));
    for (let n = a; n <= b; n++) {
      const sh = shiftOn(data, n);
      if (sh) rostered += Math.max(0, data.settings.shiftHours - (sh.leave ? sh.leave.hours : 0));
    }
    return { otHours: otMins / 60, pay, workedHours: rostered + otMins / 60 };
  }

  function hourlyRate(s) { return s.salary > 0 && s.weeklyHours > 0 ? s.salary / (s.weeklyHours * 52) : 0; }

  const api = { FIRST_DATE, firstDay, TYPES, RATES, SHIFTS, WEEKS, dayNum, isoOf, weekStart, hhmm, isRostered, shiftOn, otSpan, otPaidMins, otPay, violations, newViolations, totals, hourlyRate };
  if (typeof module !== 'undefined') module.exports = api; else root.OT = api;
})(this);
