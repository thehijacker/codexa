// BookOrbit Dash → Activity tab, rebuilt from BookOrbit's open statistics routes.
//
// BookOrbit 3.7+ locks /user-statistics/activity-* behind App Attest (only its official mobile apps
// pass). The statistics routes its own web client uses stay open, and together they carry the same
// numbers, so on a 403 the routes in server/routes/bookorbit.js build the Activity tab's response
// from those instead. Output shapes match what the old trimActivity/trimCalendar/day routes
// returned, so the client is unchanged.
//
// Two generations of those open routes exist. Newer servers have the "My Reading" set (reading-year,
// reading-calendar, reading-day, reading-rhythm, finished-books, session-length) and dropped the
// older per-chart ones (daily-reading, peak-hours, ...), which then answer 404. Each fetcher tries
// the new set first and falls back to the old one ("legacy" below) when it isn't there.
//
// Differences from BookOrbit's own activity-overview with the new set: the session length is
// BookOrbit's time-weighted "typical" one instead of a median. With the legacy set:
//  - day totals come from BookOrbit's daily reading stats, which don't split out audiobook/TTS time;
//  - the median session only counts sessions that moved progress forward (reading-pace's filter).

const DAY_MS = 86400000;
const MAX_DAYS = 3650; // BookOrbit's cap on the `days` query parameter

// ── date helpers (YYYY-MM-DD keys) ───────────────────────────────────────────

function dayInTz(date, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

function dayRange(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

// UTC instant of local midnight starting `day` in `tz` (DST-safe: re-derives the offset twice).
function zonedMidnight(day, tz) {
  const target = Date.parse(`${day}T00:00:00Z`);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(guess)).map(x => [x.type, x.value]));
    const asIfUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    guess += target - asIfUtc;
  }
  return guess;
}

// ISO week (UTC) of an instant — the bucketing BookOrbit's /session-timeline uses.
function isoWeek(ms) {
  const d = new Date(ms);
  const date = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dow);
  const year = date.getUTCFullYear();
  const week = Math.ceil(((date - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7);
  return { year, week };
}

function validTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function median(nums) {
  const s = nums.filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}

const isListening = (sessionType) => sessionType === 'tts' || sessionType === 'listen';

// ── pure builders (unit-tested) ──────────────────────────────────────────────

// dailyRows: /user-statistics/daily-reading rows ({ day, readingSeconds, eventsCount }), local days.
// knownYears: years with reading, when the server lists them itself (the rows may cover one year only).
function buildCalendar(dailyRows, year, today, knownYears = []) {
  const byDay = new Map((dailyRows || []).map(r => [r.day, r]));
  const years = new Set([Number(today.slice(0, 4)), ...knownYears.map(Number)]);
  for (const r of dailyRows || []) if (Number(r.readingSeconds) > 0) years.add(Number(String(r.day).slice(0, 4)));
  return {
    year,
    availableYears: [...years].sort((a, b) => a - b),
    days: dayRange(`${year}-01-01`, `${year}-12-31`).map(day => {
      const r = byDay.get(day);
      return { day, readingSeconds: Number(r?.readingSeconds) || 0, sessionsCount: Number(r?.eventsCount) || 0 };
    }),
  };
}

function buildOverview({ tz, today, dailyRows, peakHours, sources, completion, pace, readingGoal, readingStreak, typicalSessionSeconds = null, availableYears }) {
  const year = Number(today.slice(0, 4));
  const byDay = new Map((dailyRows || []).map(r => [r.day, Number(r.readingSeconds) || 0]));
  const allDays = dayRange(addDays(today, -364), today).map(day => ({ day, readingSeconds: byDay.get(day) || 0 }));
  const sum = (arr) => arr.reduce((a, d) => a + d.readingSeconds, 0);

  // Goal: same arithmetic as BookOrbit's activity-overview (completions per month this year).
  const months = (Array.isArray(completion) ? completion : []).map(m => ({ year: Number(m.year), month: Number(m.month), count: Number(m.count) || 0 }));
  const countFor = new Map(months.map(m => [`${m.year}-${m.month}`, m.count]));
  const rawGoal = Number(readingGoal?.goalBooks);
  const goalBooks = Number.isFinite(rawGoal) && rawGoal > 0 ? Math.round(rawGoal) : null;
  let completedBooks = 0;
  const points = Array.from({ length: 12 }, (_, i) => {
    completedBooks += countFor.get(`${year}-${i + 1}`) || 0;
    return { month: i + 1, actualCumulative: completedBooks, targetCumulative: goalBooks == null ? null : Number(((goalBooks * (i + 1)) / 12).toFixed(2)) };
  });
  const dayOfYear = daysBetween(`${year}-01-01`, today) + 1;
  const daysInYear = daysBetween(`${year}-01-01`, `${year + 1}-01-01`);
  const projectedBooks = Number(((completedBooks / dayOfYear) * daysInYear).toFixed(1));
  let status = null;
  if (goalBooks != null) {
    const delta = completedBooks - (goalBooks * dayOfYear) / daysInYear;
    status = delta >= 0.5 ? 'ahead' : delta <= -0.5 ? 'behind' : 'on_pace';
  }

  // Rhythm: weekday averages over the last 365 local days, as BookOrbit does; hours by session start.
  const wdTotal = Array(7).fill(0), wdCount = Array(7).fill(0);
  for (const d of allDays) {
    const dow = new Date(`${d.day}T00:00:00Z`).getUTCDay();
    wdTotal[dow] += d.readingSeconds;
    wdCount[dow] += 1;
  }
  const weekdays = wdTotal.map((t, dow) => ({ dayOfWeek: dow, averageReadingSeconds: Math.round(t / Math.max(1, wdCount[dow])) }));
  const hours = Array.from({ length: 24 }, (_, h) => {
    const row = (Array.isArray(peakHours) ? peakHours : []).find(x => Number(x.hour) === h);
    return { hour: h, readingSeconds: Number(row?.readingSeconds) || 0 };
  });
  const argMax = (arr, key, idKey) => arr.some(x => x[key] > 0) ? arr.reduce((b, x) => (x[key] > b[key] ? x : b))[idKey] : null;

  return {
    timezone: tz,
    snapshot: {
      todaySeconds:      sum(allDays.slice(-1)),
      lastSevenDays:     sum(allDays.slice(-7)),
      previousSevenDays: sum(allDays.slice(-14, -7)),
      currentStreak:     Number(readingStreak?.currentStreak) || 0,
      longestStreak:     Number(readingStreak?.longestStreak) || 0,
      completedBooksYtd: completedBooks,
    },
    goal: { year, goalBooks, completedBooks, projectedBooks, status, points },
    rhythm: {
      weekdays,
      hours,
      favoriteDayOfWeek: argMax(weekdays, 'averageReadingSeconds', 'dayOfWeek'),
      peakHour:          argMax(hours, 'readingSeconds', 'hour'),
    },
    sources: (sources?.slices || []).map(x => ({ bucket: x.bucket, totalSeconds: Number(x.readingSeconds ?? x.totalSeconds) || 0 })).filter(x => x.totalSeconds > 0),
    completion: { months },
    medianSessionSeconds: median((Array.isArray(pace) ? pace : []).map(p => Number(p.durationSeconds))),
    typicalSessionSeconds,
    calendar: buildCalendar(dailyRows, year, today, availableYears),
  };
}

// The part of a session that falls on [dayStart, dayEnd), pro-rated by wall-clock overlap (a
// session's active duration can be shorter than its start→end span).
function secondsOnDay(item, dayStart, dayEnd) {
  const s = Date.parse(item.startedAt), e = Date.parse(item.endedAt);
  const dur = Number(item.durationSeconds) || 0;
  if (!Number.isFinite(s)) return 0;
  if (!Number.isFinite(e) || e <= s) return s >= dayStart && s < dayEnd ? dur : 0;
  const overlap = Math.min(e, dayEnd) - Math.max(s, dayStart);
  return overlap > 0 ? Math.round(dur * overlap / (e - s)) : 0;
}

// timelineItems: /user-statistics/session-timeline items; details: Map(sessionId -> per-book session).
function buildDay(day, dayStart, dayEnd, timelineItems, details) {
  const seen = new Set();
  const sessions = [];
  for (const it of timelineItems) {
    if (seen.has(it.sessionId)) continue;
    seen.add(it.sessionId);
    const onDay = secondsOnDay(it, dayStart, dayEnd);
    if (onDay <= 0) continue;
    const d = details.get(it.sessionId);
    if (d && isListening(d.sessionType)) continue;
    sessions.push({
      bookId:               it.bookId,
      bookTitle:            it.bookTitle || null,
      startedAt:            it.startedAt,
      endedAt:              it.endedAt,
      durationOnDaySeconds: onDay,
      progressDelta:        d?.progressDelta ?? null,
      sourceBucket:         it.bookSource || 'bookorbit',
    });
  }
  sessions.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  return { readingSeconds: sessions.reduce((a, x) => a + x.durationOnDaySeconds, 0), sessions };
}

// ── "My Reading" routes → the builders' inputs (pure, unit-tested) ───────────

// BookOrbit's own grouping (toReadingSessionSourceBucket): web, manual and unknown are "bookorbit".
const SOURCE_BUCKETS = new Set(['ios', 'watchos', 'android', 'koreader', 'kobo']);
const bucketOf = (device) => (SOURCE_BUCKETS.has(device) ? device : 'bookorbit');

const calendarRows = (cal) => (cal?.days || []).map(d => ({ day: d.day, readingSeconds: d.readingSeconds, eventsCount: d.sessionsCount }));

// recent: the last 12 months; thisYear: reading-year for the current year.
function fromMyReading({ recent, thisYear, rhythm, finished, sessionLength }) {
  const hours = new Map();
  for (const c of rhythm?.cells || []) hours.set(c.hour, (hours.get(c.hour) || 0) + (Number(c.readingSeconds) || 0));
  const sources = new Map();
  for (const p of recent.parts || []) {
    if (p.medium === 'listening') continue;
    const b = bucketOf(p.device);
    sources.set(b, (sources.get(b) || 0) + (Number(p.seconds) || 0));
  }
  return {
    tz:             recent.period.timezone,
    today:          recent.period.today,
    dailyRows:      calendarRows(recent),
    peakHours:      [...hours].map(([hour, readingSeconds]) => ({ hour, readingSeconds })),
    sources:        { slices: [...sources].map(([bucket, readingSeconds]) => ({ bucket, readingSeconds })) },
    completion:     finished?.months || [],
    pace:           [],
    readingGoal:    thisYear,
    readingStreak:  thisYear,
    typicalSessionSeconds: sessionLength?.typicalSeconds ?? null,
    availableYears: thisYear?.availableYears || [],
  };
}

function fromReadingDay(data) {
  return {
    readingSeconds: Number(data.readingSeconds) || 0,
    sessions: (data.sessions || []).filter(s => s.medium !== 'listening').map(s => ({
      bookId:               s.bookId,
      bookTitle:            s.bookTitle || null,
      startedAt:            s.startedAt,
      endedAt:              s.endedAt,
      durationOnDaySeconds: Number(s.secondsOnDay) || 0,
      progressDelta:        s.progressDelta ?? null,
      sourceBucket:         bucketOf(s.device),
    })),
  };
}

// ── fetchers (talk to BookOrbit through bookorbitSync.api) ───────────────────

// One of the new routes; null means this server doesn't have them.
async function myReading(api, userId, ctx, path) {
  const r = await api(userId, ctx, 'GET', `/user-statistics/${path}`);
  if (r.status === 404) return null;
  if (!r.ok || !r.data) throw new Error(`${path} HTTP ${r.status}`);
  return r.data;
}

async function fetchOverview(api, userId, ctx) {
  const recent = await myReading(api, userId, ctx, 'reading-calendar?period=last-12-months');
  if (!recent) return legacyOverview(api, userId, ctx);
  // The rest only fills single cards, so one failing shouldn't take the whole tab down.
  const get = (path) => myReading(api, userId, ctx, path).catch(() => null);
  const [thisYear, rhythm, finished, sessionLength] = await Promise.all([
    get('reading-year'),
    get('reading-rhythm?period=last-12-months'),
    get('finished-books'),
    get('session-length?period=last-12-months'),
  ]);
  return buildOverview(fromMyReading({ recent, thisYear, rhythm, finished, sessionLength }));
}

async function fetchCalendar(api, userId, ctx, year) {
  const cal = await myReading(api, userId, ctx, `reading-calendar?period=${year}`);
  if (!cal) return legacyCalendar(api, userId, ctx, year);
  const thisYear = await myReading(api, userId, ctx, 'reading-year').catch(() => null);
  return buildCalendar(calendarRows(cal), year, cal.period.today, thisYear?.availableYears || []);
}

async function fetchDay(api, userId, ctx, day) {
  const data = await myReading(api, userId, ctx, `reading-day/${day}`);
  return data ? fromReadingDay(data) : legacyDay(api, userId, ctx, day);
}

// ── legacy fetchers (BookOrbit versions without the routes above) ────────────

const tzCache = new Map(); // userId -> { at, tz }
const TZ_TTL_MS = 10 * 60 * 1000;

async function userTimezone(api, userId, ctx) {
  const c = tzCache.get(userId);
  if (c && Date.now() - c.at < TZ_TTL_MS) return c.tz;
  const r = await api(userId, ctx, 'GET', '/auth/me');
  const raw = r.ok ? r.data?.settings?.timezone : null;
  const tz = raw && validTz(raw) ? raw : 'UTC';
  tzCache.set(userId, { at: Date.now(), tz });
  return tz;
}

async function fetchDailyRows(api, userId, ctx, days) {
  const r = await api(userId, ctx, 'GET', `/user-statistics/daily-reading?days=${Math.min(MAX_DAYS, Math.max(1, days))}`);
  if (!r.ok || !Array.isArray(r.data)) throw new Error(`daily-reading HTTP ${r.status}`);
  return r.data;
}

async function legacyOverview(api, userId, ctx) {
  const tz = await userTimezone(api, userId, ctx);
  const today = dayInTz(new Date(), tz);
  const get = (p) => api(userId, ctx, 'GET', p);
  const [dailyRows, peak, src, comp, pace, widgets] = await Promise.all([
    fetchDailyRows(api, userId, ctx, MAX_DAYS), // whole history: also yields the calendar's year list
    get('/user-statistics/peak-hours?days=365'),
    get('/user-statistics/reading-source-distribution?days=365'),
    get('/user-statistics/completion-timeline?days=400'),
    get('/user-statistics/reading-pace?days=365'),
    api(userId, ctx, 'POST', '/dashboard/widgets/batch', { widgets: ['reading-goal', 'reading-streak'] }),
  ]);
  const widget = (type) => {
    const it = widgets.ok && Array.isArray(widgets.data?.items) ? widgets.data.items.find(x => x.type === type) : null;
    return it && !it.failed ? it.data : null;
  };
  return buildOverview({
    tz, today, dailyRows,
    peakHours:  peak.ok ? peak.data : [],
    sources:    src.ok ? src.data : null,
    completion: comp.ok ? comp.data : [],
    pace:       pace.ok ? pace.data : [],
    readingGoal:   widget('reading-goal'),
    readingStreak: widget('reading-streak'),
  });
}

async function legacyCalendar(api, userId, ctx, year) {
  const tz = await userTimezone(api, userId, ctx);
  const today = dayInTz(new Date(), tz);
  return buildCalendar(await fetchDailyRows(api, userId, ctx, MAX_DAYS), year, today);
}

// Sessions of one local day: the ISO week(s) of session-timeline covering it, then each book's own
// session list (date-bounded to the day) for the progress delta and session type.
const DETAIL_PAGE_SIZE = 100, DETAIL_MAX_PAGES = 5;

async function legacyDay(api, userId, ctx, day) {
  const tz = await userTimezone(api, userId, ctx);
  const dayStart = zonedMidnight(day, tz);
  const dayEnd = zonedMidnight(addDays(day, 1), tz);
  // A session started up to a day earlier can run past midnight into this day.
  const weeks = new Map();
  for (const ms of [dayStart - DAY_MS, dayStart, dayEnd - 1]) { const w = isoWeek(ms); weeks.set(`${w.year}-${w.week}`, w); }
  const items = [];
  for (const w of weeks.values()) {
    const r = await api(userId, ctx, 'GET', `/user-statistics/session-timeline?year=${w.year}&week=${w.week}`);
    if (!r.ok) throw new Error(`session-timeline HTTP ${r.status}`);
    items.push(...(r.data?.items || []));
  }
  const wanted = items.filter(it => secondsOnDay(it, dayStart, dayEnd) > 0);
  const details = new Map();
  for (const bookId of [...new Set(wanted.map(it => it.bookId).filter(Boolean))]) {
    const ids = new Set(wanted.filter(it => it.bookId === bookId).map(it => it.sessionId));
    const range = new URLSearchParams({
      dateFrom: new Date(dayStart - DAY_MS).toISOString(), // a session that ran past midnight into this day
      dateTo:   new Date(dayEnd).toISOString(),
      pageSize: String(DETAIL_PAGE_SIZE),
    });
    for (let page = 1; page <= DETAIL_MAX_PAGES && ids.size; page++) {
      range.set('page', String(page));
      const r = await api(userId, ctx, 'GET', `/books/${bookId}/sessions?${range}`);
      const list = r.ok && Array.isArray(r.data?.items) ? r.data.items : [];
      for (const s of list) if (ids.delete(s.id)) details.set(s.id, s);
      if (list.length < DETAIL_PAGE_SIZE) break;
    }
  }
  return buildDay(day, dayStart, dayEnd, wanted, details);
}

module.exports = {
  fetchOverview, fetchCalendar, fetchDay,
  // exported for tests
  fromMyReading, fromReadingDay, buildOverview, buildCalendar, buildDay, secondsOnDay, zonedMidnight, isoWeek, dayInTz, median,
};
