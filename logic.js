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

  // England and Wales bank holidays, worked out for any year (one-off extra holidays are not predicted).
  function easter(y) {
    const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25),
      g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
      l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), mo = Math.floor((h + l - 7 * m + 114) / 31);
    return Date.UTC(y, mo - 1, ((h + l - 7 * m + 114) % 31) + 1) / 864e5;
  }
  function bankHolidays(y) {
    const day = (m, d) => Date.UTC(y, m - 1, d) / 864e5, dow = n => (n + 4) % 7; // 0 = Sunday
    const weekday = n => { while (dow(n) === 0 || dow(n) === 6) n++; return n; };
    const firstMon = m => { let n = day(m, 1); while (dow(n) !== 1) n++; return n; };
    const lastMon = m => { let n = day(m + 1, 1) - 1; while (dow(n) !== 1) n--; return n; };
    const xmas = weekday(day(12, 25));
    let boxing = weekday(day(12, 26));
    if (boxing === xmas) boxing = weekday(boxing + 1);
    // If 25 Dec is a Sunday, Boxing Day keeps Monday 26 and Christmas moves to Tuesday 27.
    const sunday = dow(day(12, 25)) === 0;
    const out = {};
    out[weekday(day(1, 1))] = "New Year's Day";
    out[easter(y) - 2] = 'Good Friday';
    out[easter(y) + 1] = 'Easter Monday';
    out[firstMon(5)] = 'Early May';
    out[lastMon(5)] = 'Spring';
    out[lastMon(8)] = 'Summer';
    out[sunday ? day(12, 27) : xmas] = 'Christmas Day';
    out[sunday ? day(12, 26) : boxing] = 'Boxing Day';
    return out;
  }

  function orthodoxEaster(y) {
    const d = (19 * (y % 19) + 15) % 30, e = (2 * (y % 4) + 4 * (y % 7) - d + 34) % 7;
    return Date.UTC(y, Math.floor((d + e + 114) / 31) - 1, ((d + e + 114) % 31) + 1) / 864e5 + 13; // Julian to Gregorian, valid to 2099
  }
  // Festivals whose date moves with lunar calendars: 'MM-DD' for 2027, 2028, 2029, 2030.
  // Each also has how many days before and after still count (sunset starts, local moon sighting).
  // ADD MORE YEARS HERE before 2031.
  const MOVING = {
    lunarNewYear: [['02-06', '01-26', '02-13', '02-03'], 0, 1],
    midAutumn: [['09-15', '10-03', '09-22', '09-12'], 0, 0],
    holi: [['03-22', '03-11', '03-01', '03-19'], 1, 1],
    diwali: [['10-29', '10-17', '11-05', '10-26'], 1, 0],
    vesak: [['05-20', '05-08', '05-27', '05-17'], 0, 0],
    ramadan: [['02-08', '01-28', '01-16', '01-05'], 0, 29],
    eidFitr: [['03-09', '02-26', '02-14', '02-04'], 0, 1],
    eidAdha: [['05-16', '05-05', '04-24', '04-13'], 0, 1],
    passover: [['04-22', '04-11', '03-31', '04-18'], 1, 7],
    roshHashanah: [['10-02', '09-21', '09-10', '09-28'], 1, 1],
    yomKippur: [['10-11', '09-30', '09-19', '10-07'], 1, 0],
    hanukkah: [['12-25', '12-13', '12-02', '12-21'], 1, 7]
  };
  function isMoving(key, n) {
    const [dates, before, after] = MOVING[key];
    return dates.some((md, i) => { const start = dayNum(`${2027 + i}-${md}`); return n >= start - before && n <= start + after; });
  }

  // Achievements, worked out from the entries each time. Only finished shifts and overtime count.
  function achievements(data, nowMin) {
    const t = Math.floor(nowMin / 1440), s = data.settings, set = !!(s.startDate && s.salary > 0), first = firstDay(s);
    const worked = new Set(), onLeave = new Set();
    let shifts = 0, weekends = 0, leaveDays = 0, partial = 0, run = 0, bestRun = 0, hol = {}, mostLeave = 0;
    const holidayYear = n => { const d = new Date(n * 864e5); return d.getUTCFullYear() - (d.getUTCMonth() < s.holidayMonth - 1 ? 1 : 0); };
    if (set) for (let n = first; n <= t; n++) {
      const sh = shiftOn(data, n);
      if (!sh) continue;
      if (sh.worked.length && sh.end <= nowMin) { shifts++; worked.add(n); if (n - weekStart(n) > 4) weekends++; }
      if (n >= t) continue;
      if (sh.leave) {
        leaveDays++;
        onLeave.add(n);
        if (sh.worked.length) partial++;
        const y = holidayYear(n);
        hol[y] = (hol[y] || 0) + sh.leave.hours; mostLeave = Math.max(mostLeave, hol[y]);
      }
      run = sh.leave && !sh.worked.length ? run + 1 : 0; bestRun = Math.max(bestRun, run);
    }
    const done = set ? liveOt(data).filter(o => otSpan(o)[1] <= nowMin) : [];
    done.forEach(o => worked.add(dayNum(o.date)));
    const hours = done.reduce((x, o) => x + otPaidMins(o) / 60, 0), pay = done.reduce((x, o) => x + otPay(o), 0);
    const holidaysFor = n => bankHolidays(new Date(n * 864e5).getUTCFullYear())[n];
    const dates = [...worked].map(n => { const d = new Date(n * 864e5); return { n, y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay(), bh: holidaysFor(n) }; });
    const any = f => dates.some(f) ? 1 : 0, on = (m, d) => any(x => x.m === m && x.d === d), named = name => any(x => x.bh === name);
    const bhDays = dates.filter(x => x.bh).length;

    const list = [], add = (group, icon, name, how, have, need) =>
      list.push({ group, icon, name, how, have: Math.min(have, need), need, got: have >= need });
    const tiers = (group, have, rows) => rows.forEach(([need, icon, name, how]) => add(group, icon, name, how, have, need));
    const G = { sh: 'Shifts', bh: 'Bank holidays', fe: 'Special days', mo: 'Around the year', ot: 'Overtime', pay: 'Earnings', ty: 'Overtime types', lv: 'Time off', ms: 'Milestones', wd: 'World celebrations' };

    tiers(G.sh, shifts, [[1, '👟', 'First Shift', 'Complete your first shift'], [50, '🌙', 'Night Owl', 'Complete 50 shifts'], [100, '💯', 'Centurion', 'Complete 100 shifts'],
      [200, '🦉', 'Wise Owl', 'Complete 200 shifts'], [300, '🌌', 'Stargazer', 'Complete 300 shifts'], [500, '🛡️', 'Veteran', 'Complete 500 shifts'], [1000, '👑', 'Legend', 'Complete 1,000 shifts']]);
    tiers(G.sh, weekends, [[1, '🛋️', 'Weekender', 'Work a weekend shift'], [10, '📆', 'Weekend Regular', 'Work 10 weekend shifts'], [25, '🎡', 'Weekend Hero', 'Work 25 weekend shifts']]);

    tiers(G.bh, bhDays, [[1, '🏦', 'Bank On Me', 'Work your first bank holiday'], [3, '🥉', 'Holiday Cover', 'Work 3 bank holidays'], [5, '🥈', 'Holiday Regular', 'Work 5 bank holidays'], [10, '🥇', 'Holiday Hero', 'Work 10 bank holidays']]);
    add(G.bh, '🎆', 'Fresh Start', "Work New Year's Day", on(1, 1), 1);
    add(G.bh, '✝️', 'Good Friday', 'Work Good Friday', named('Good Friday'), 1);
    add(G.bh, '🐣', 'Egg Hunter', 'Work Easter Monday', named('Easter Monday'), 1);
    add(G.bh, '🌷', 'May Day', 'Work the early May bank holiday', named('Early May'), 1);
    add(G.bh, '🐝', 'Spring Forward', 'Work the spring bank holiday', named('Spring'), 1);
    add(G.bh, '🍦', 'Summer Shift', 'Work the August bank holiday', named('Summer'), 1);
    add(G.bh, '🎄', 'Christmas Cracker', 'Work Christmas Day', on(12, 25), 1);
    add(G.bh, '🥊', 'Boxing Clever', 'Work Boxing Day', on(12, 26), 1);
    add(G.bh, '💎', 'Premium Day', 'Do overtime on a bank holiday', done.some(o => holidaysFor(dayNum(o.date))) ? 1 : 0, 1);

    add(G.fe, '🎅', "Santa's Helper", 'Work Christmas Eve', on(12, 24), 1);
    add(G.fe, '🥂', 'Auld Lang Syne', "Work New Year's Eve", on(12, 31), 1);
    add(G.fe, '💘', 'Valentine', "Work Valentine's Day", on(2, 14), 1);
    add(G.fe, '🥞', 'Flipping Good', 'Work Pancake Day', any(x => x.n === easter(x.y) - 47), 1);
    add(G.fe, '☘️', 'Lucky Shift', "Work St Patrick's Day", on(3, 17), 1);
    add(G.fe, '🐉', 'Dragon Slayer', "Work St George's Day", on(4, 23), 1);
    add(G.fe, '🐰', 'Easter Bunny', 'Work Easter Sunday', any(x => x.n === easter(x.y)), 1);
    add(G.fe, '🎃', 'Spooky Shift', 'Work Halloween', on(10, 31), 1);
    add(G.fe, '🎇', 'Sparkler', 'Work Bonfire Night', on(11, 5), 1);
    add(G.fe, '🐸', 'Leap of Faith', 'Work on 29 February', on(2, 29), 1);
    add(G.fe, '🐈‍⬛', 'Unlucky for Some', 'Work a Friday the 13th', any(x => x.d === 13 && x.dow === 5), 1);
    add(G.fe, '🌞', 'Longest Day', 'Work on 21 June', on(6, 21), 1);

    ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'].forEach((name, i) =>
      add(G.mo, ['❄️', '❤️', '🌱', '🌧️', '🌸', '☀️', '🏝️', '🌻', '🍂', '🍁', '🧣', '⛄'][i], name, `Work in ${name}`, any(x => x.m === i + 1), 1));

    tiers(G.ot, done.length, [[1, '⏱️', 'Extra Mile', 'Complete your first overtime'], [5, '✋', 'High Five', 'Complete 5 overtime entries'], [10, '🎳', 'Ten Pin', 'Complete 10 overtime entries'],
      [25, '🧱', 'Building Up', 'Complete 25 overtime entries'], [50, '⚙️', 'Well Oiled', 'Complete 50 overtime entries'], [75, '🚂', 'Full Steam', 'Complete 75 overtime entries'], [100, '🏔️', 'Summit', 'Complete 100 overtime entries']]);
    tiers(G.ot, hours, [[10, '🔟', 'Double Digits', '10 overtime hours'], [25, '🕰️', 'Clocking Up', '25 overtime hours'], [50, '🚀', 'Half Century', '50 overtime hours'], [100, '🎯', 'Ton Up', '100 overtime hours'],
      [150, '🧗', 'Climber', '150 overtime hours'], [200, '🛰️', 'In Orbit', '200 overtime hours'], [300, '🪐', 'Out There', '300 overtime hours'], [500, '🌠', 'Stellar', '500 overtime hours']]);

    tiers(G.pay, pay, [[100, '🪙', 'First Hundred', '£100'], [250, '🛍️', 'Treat Yourself', '£250'], [500, '💷', 'Pocket Money', '£500'], [1000, '💵', 'Grand', '£1,000'], [2000, '💰', 'Nest Egg', '£2,000'],
      [3000, '✈️', 'Holiday Fund', '£3,000'], [5000, '🏦', 'High Five K', '£5,000'], [7500, '🚗', 'New Wheels', '£7,500'], [10000, '🏡', 'Deposit Builder', '£10,000']].map(r => [r[0], r[1], r[2], `${r[3]} overtime (Gross)`]));

    const icons = ['🎣', '🔒', '🕵️', '💳', '⚖️'], firsts = ['Gone Phishing', 'Gatekeeper', 'Detective', 'Card Shark', 'Risk Taker'];
    const count = type => done.filter(o => o.type === type).length;
    TYPES.forEach((type, i) => add(G.ty, icons[i], firsts[i], `Do ${type} overtime`, count(type), 1));
    TYPES.forEach((type, i) => add(G.ty, '🎓', `${type} Pro`, `10 ${type} overtime entries`, count(type), 10));
    add(G.ty, '🧩', 'All-Rounder', 'Work all 5 overtime types', TYPES.filter(count).length, TYPES.length);
    [[1, '🥄', 'Steady Rate'], [1.5, '📈', 'Time and a Half'], [2, '✌️', 'Double Time'], [3, '🔥', 'Triple Threat']].forEach(([r, icon, name]) =>
      add(G.ty, icon, name, `Do overtime at x${r}`, done.some(o => o.rate === r) ? 1 : 0, 1));

    tiers(G.lv, leaveDays, [[1, '🌴', 'Out of Office', 'Take your first annual leave'], [5, '🧳', 'Packed Bags', 'Take leave on 5 shifts'], [10, '🏕️', 'Explorer', 'Take leave on 10 shifts'],
      [20, '🗺️', 'Globetrotter', 'Take leave on 20 shifts'], [30, '😎', 'Professional Relaxer', 'Take leave on 30 shifts']]);
    tiers(G.lv, bestRun, [[5, '🏖️', 'Proper Break', 'Take 5 shifts off in a row'], [10, '🛳️', 'Long Haul', 'Take 10 shifts off in a row']]);
    add(G.lv, '🌅', 'Half and Half', 'Take leave for part of a shift', partial, 1);
    add(G.lv, '🎉', 'Not a Drop Wasted', 'Use your whole holiday allowance in a year', s.holidayHours > 0 && mostLeave >= s.holidayHours ? 1 : 0, 1);

    const age = set ? Math.max(0, t - first) : 0;
    add(G.ms, '💾', 'Safe and Sound', 'Save a backup', data.backup ? 1 : 0, 1);
    tiers(G.ms, age, [[30, '🌱', 'Settling In', '30 days since your start date'], [182, '🌿', 'Half a Year', '6 months since your start date'], [365, '🎂', 'One Year In', 'A year since your start date'], [730, '🌳', 'Deep Roots', 'Two years since your start date']]);

    // World celebrations unlock whether you worked that day or booked it off to celebrate.
    const marked = [...new Set([...worked, ...onLeave])];
    const moving = key => marked.some(n => isMoving(key, n)) ? 1 : 0;
    const fixed = (m, d) => marked.some(n => { const x = new Date(n * 864e5); return x.getUTCMonth() + 1 === m && x.getUTCDate() === d; }) ? 1 : 0;
    const world = (icon, name, what, have) => add(G.wd, icon, name, what, have, 1);
    world('🧧', 'Lunar New Year', 'Lunar New Year', moving('lunarNewYear'));
    world('🥮', 'Mooncake', 'Mid-Autumn Festival', moving('midAutumn'));
    world('🎨', 'Colour Burst', 'Holi', moving('holi'));
    world('🌾', 'Harvest Joy', 'Vaisakhi (14 April)', fixed(4, 14));
    world('🪔', 'Festival of Lights', 'Diwali', moving('diwali'));
    world('🪷', 'Lotus', 'Vesak', moving('vesak'));
    world('🌷', 'New Day', 'Nowruz (20 March)', fixed(3, 20));
    world('🌙', 'Ramadan', 'A day in Ramadan', moving('ramadan'));
    world('✨', 'Eid Mubarak', 'Eid al-Fitr', moving('eidFitr'));
    world('🐑', 'Feast of Sacrifice', 'Eid al-Adha', moving('eidAdha'));
    world('🍷', 'Freedom Seder', 'Passover', moving('passover'));
    world('🍯', 'Sweet New Year', 'Rosh Hashanah', moving('roshHashanah'));
    world('🕊️', 'Reflection', 'Yom Kippur', moving('yomKippur'));
    world('🕎', 'Eight Nights', 'Hanukkah', moving('hanukkah'));
    world('⛪', 'Orthodox Christmas', '7 January', fixed(1, 7));
    world('🥚', 'Orthodox Easter', 'Orthodox Easter Sunday', marked.some(n => n === orthodoxEaster(new Date(n * 864e5).getUTCFullYear())) ? 1 : 0);
    world('💦', 'Splash', 'Songkran (13 April)', fixed(4, 13));
    world('🌼', 'Daffodil', "St David's Day (1 March)", fixed(3, 1));
    world('🏴', 'Saltire', "St Andrew's Day (30 November)", fixed(11, 30));
    world('🦃', 'Give Thanks', 'US Thanksgiving', marked.some(n => { const x = new Date(n * 864e5); return x.getUTCMonth() === 10 && x.getUTCDay() === 4 && x.getUTCDate() >= 22 && x.getUTCDate() <= 28; }) ? 1 : 0);
    world('✊', 'Juneteenth', '19 June', fixed(6, 19));
    world('💀', 'Remember Me', 'Day of the Dead (2 November)', fixed(11, 2));
    world('🌮', 'Fiesta', 'Cinco de Mayo (5 May)', fixed(5, 5));
    world('🌍', 'Africa Day', '25 May', fixed(5, 25));
    world('🚢', 'Windrush', 'Windrush Day (22 June)', fixed(6, 22));
    world('🪁', 'Jai Hind', 'Indian Independence Day (15 August)', fixed(8, 15));
    world('⭐', 'Green and White', 'Pakistan Independence Day (14 August)', fixed(8, 14));
    world('🦅', 'Naija', 'Nigerian Independence Day (1 October)', fixed(10, 1));
    world('🕯️', 'Niepodległość', 'Polish Independence Day (11 November)', fixed(11, 11));
    world('💜', 'Her Day', "International Women's Day (8 March)", fixed(3, 8));
    return list;
  }

  function hourlyRate(s) { return s.salary > 0 && s.weeklyHours > 0 ? s.salary / (s.weeklyHours * 52) : 0; }

  const api = { orthodoxEaster, isMoving, easter, bankHolidays, achievements, FIRST_DATE, firstDay, TYPES, RATES, SHIFTS, WEEKS, dayNum, isoOf, weekStart, hhmm, isRostered, shiftOn, otSpan, otPaidMins, otPay, violations, newViolations, totals, hourlyRate };
  if (typeof module !== 'undefined') module.exports = api; else root.OT = api;
})(this);
