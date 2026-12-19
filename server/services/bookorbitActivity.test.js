const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('./bookorbitActivity');

test('zonedMidnight finds local midnight, including across DST changes', () => {
  assert.equal(new Date(a.zonedMidnight('2026-12-08', 'Europe/Ljubljana')).toISOString(), '2026-12-07T23:00:00.000Z');
  assert.equal(new Date(a.zonedMidnight('2026-07-01', 'Europe/Ljubljana')).toISOString(), '2026-06-30T22:00:00.000Z');
  assert.equal(new Date(a.zonedMidnight('2026-03-29', 'Europe/Ljubljana')).toISOString(), '2026-03-28T23:00:00.000Z'); // DST starts that day
  assert.equal(new Date(a.zonedMidnight('2026-12-08', 'America/New_York')).toISOString(), '2026-12-08T05:00:00.000Z');
  assert.equal(new Date(a.zonedMidnight('2026-12-08', 'UTC')).toISOString(), '2026-12-08T00:00:00.000Z');
});

test('isoWeek matches ISO-8601, including year boundaries', () => {
  assert.deepEqual(a.isoWeek(Date.parse('2026-12-01T12:00:00Z')), { year: 2026, week: 49 });
  assert.deepEqual(a.isoWeek(Date.parse('2027-01-01T12:00:00Z')), { year: 2026, week: 53 });
  assert.deepEqual(a.isoWeek(Date.parse('2024-12-30T12:00:00Z')), { year: 2025, week: 1 });
});

test('secondsOnDay pro-rates a session that crosses midnight', () => {
  const start = Date.parse('2026-12-08T00:00:00Z'), end = Date.parse('2026-12-09T00:00:00Z');
  const s = { startedAt: '2026-12-07T23:00:00Z', endedAt: '2026-12-08T01:00:00Z', durationSeconds: 3600 };
  assert.equal(a.secondsOnDay(s, start, end), 1800);
  assert.equal(a.secondsOnDay({ ...s, startedAt: '2026-12-08T10:00:00Z', endedAt: '2026-12-08T10:30:00Z', durationSeconds: 1500 }, start, end), 1500);
  assert.equal(a.secondsOnDay({ ...s, startedAt: '2026-12-09T10:00:00Z', endedAt: '2026-12-09T10:30:00Z' }, start, end), 0);
});

test('buildDay keeps reading sessions, adds progress, drops listening and duplicates', () => {
  const start = Date.parse('2026-12-08T00:00:00Z'), end = Date.parse('2026-12-09T00:00:00Z');
  const items = [
    { sessionId: 2, bookId: 5, bookTitle: 'B', bookSource: 'koreader', startedAt: '2026-12-08T20:00:00.000Z', endedAt: '2026-12-08T20:10:00.000Z', durationSeconds: 600 },
    { sessionId: 1, bookId: 5, bookTitle: 'B', bookSource: 'bookorbit', startedAt: '2026-12-08T08:00:00.000Z', endedAt: '2026-12-08T08:05:00.000Z', durationSeconds: 300 },
    { sessionId: 1, bookId: 5, bookTitle: 'B', bookSource: 'bookorbit', startedAt: '2026-12-08T08:00:00.000Z', endedAt: '2026-12-08T08:05:00.000Z', durationSeconds: 300 },
    { sessionId: 3, bookId: 6, bookTitle: 'Audio', bookSource: 'bookorbit', startedAt: '2026-12-08T09:00:00.000Z', endedAt: '2026-12-08T10:00:00.000Z', durationSeconds: 3600 },
  ];
  const details = new Map([[1, { progressDelta: 2.5, sessionType: 'read' }], [3, { progressDelta: 1, sessionType: 'listen' }]]);
  const out = a.buildDay('2026-12-08', start, end, items, details);
  assert.equal(out.readingSeconds, 900);
  assert.deepEqual(out.sessions.map(x => [x.startedAt.slice(11, 16), x.progressDelta, x.sourceBucket]), [['08:00', 2.5, 'bookorbit'], ['20:00', null, 'koreader']]);
});

test('buildOverview reproduces BookOrbit activity-overview arithmetic', () => {
  const o = a.buildOverview({
    tz: 'Europe/Ljubljana',
    today: '2026-12-08',
    dailyRows: [
      { day: '2026-12-08', readingSeconds: 600, eventsCount: 1 },
      { day: '2026-12-07', readingSeconds: 1200, eventsCount: 2 },  // Monday
      { day: '2026-11-30', readingSeconds: 300, eventsCount: 1 },   // Monday, previous week
      { day: '2024-05-01', readingSeconds: 100, eventsCount: 1 },
    ],
    peakHours: [{ hour: 21, readingSeconds: 900 }, { hour: 8, readingSeconds: 100 }],
    sources: { totalSeconds: 10, slices: [{ bucket: 'koreader', readingSeconds: 10 }, { bucket: 'kobo', readingSeconds: 0 }] },
    completion: [{ year: 2025, month: 12, count: 1 }, { year: 2026, month: 1, count: 3 }, { year: 2026, month: 12, count: 1 }],
    pace: [{ durationSeconds: 60 }, { durationSeconds: 600 }, { durationSeconds: 300 }],
    readingGoal: { goalBooks: 50 },
    readingStreak: { currentStreak: 2, longestStreak: 22 },
  });
  assert.deepEqual(o.snapshot, { todaySeconds: 600, lastSevenDays: 1800, previousSevenDays: 300, currentStreak: 2, longestStreak: 22, completedBooksYtd: 4 });
  assert.equal(o.goal.goalBooks, 50);
  assert.equal(o.goal.completedBooks, 4);
  assert.equal(o.goal.points[0].actualCumulative, 3);
  assert.equal(o.goal.points[11].targetCumulative, 50);
  assert.equal(o.goal.status, 'behind');
  assert.equal(o.goal.projectedBooks, Number((4 / 342 * 365).toFixed(1)));
  assert.equal(o.rhythm.favoriteDayOfWeek, 1); // Monday: 1500s over 53 Mondays beats Tuesday's 600s over 52
  assert.equal(o.rhythm.peakHour, 21);
  assert.equal(o.rhythm.hours.length, 24);
  assert.deepEqual(o.sources, [{ bucket: 'koreader', totalSeconds: 10 }]);
  assert.equal(o.medianSessionSeconds, 300);
  assert.equal(o.calendar.year, 2026);
  assert.deepEqual(o.calendar.availableYears, [2024, 2026]);
  assert.equal(o.calendar.days.length, 365);
  assert.deepEqual(o.calendar.days.find(d => d.day === '2026-12-07'), { day: '2026-12-07', readingSeconds: 1200, sessionsCount: 2 });
});

test('buildOverview copes with an empty account and no goal', () => {
  const o = a.buildOverview({ tz: 'UTC', today: '2026-01-01', dailyRows: [], peakHours: [], sources: null, completion: [], pace: [], readingGoal: null, readingStreak: null });
  assert.equal(o.goal.goalBooks, null);
  assert.equal(o.goal.status, null);
  assert.equal(o.rhythm.favoriteDayOfWeek, null);
  assert.equal(o.rhythm.peakHour, null);
  assert.equal(o.medianSessionSeconds, null);
  assert.deepEqual(o.calendar.availableYears, [2026]);
});

const period = { key: 'last-12-months', today: '2026-12-19', timezone: 'Europe/Ljubljana' };
const myReadingRoutes = {
  'reading-calendar?period=last-12-months': {
    period,
    days: [
      { day: '2026-12-18', readingSeconds: 600, listeningSeconds: 900, sessionsCount: 3 },
      { day: '2026-12-19', readingSeconds: 300, listeningSeconds: 0, sessionsCount: 1 },
    ],
    parts: [
      { day: '2026-12-18', device: 'web', medium: 'reading', seconds: 400 },
      { day: '2026-12-18', device: 'koreader', medium: 'reading', seconds: 200 },
      { day: '2026-12-18', device: 'ios', medium: 'listening', seconds: 900 },
      { day: '2026-12-19', device: 'unknown', medium: 'reading', seconds: 300 },
    ],
  },
  'reading-year': { period, availableYears: [2026, 2024], goalBooks: 50, currentStreak: 2, longestStreak: 22 },
  'reading-rhythm?period=last-12-months': { period, cells: [{ dayOfWeek: 0, hour: 21, readingSeconds: 500 }, { dayOfWeek: 1, hour: 21, readingSeconds: 100 }, { dayOfWeek: 1, hour: 8, readingSeconds: 300 }] },
  'finished-books': { period, months: [{ year: 2025, month: 12, count: 4 }, { year: 2026, month: 3, count: 2 }] },
  'session-length?period=last-12-months': { period, typicalSeconds: 1910 },
  'reading-calendar?period=2024': { period, days: [{ day: '2024-02-29', readingSeconds: 60, listeningSeconds: 0, sessionsCount: 1 }], parts: [] },
  'reading-day/2026-12-18': {
    readingSeconds: 600, listeningSeconds: 900,
    sessions: [
      { id: 1, bookId: 5, bookTitle: 'B', medium: 'reading', device: 'web', startedAt: 's', endedAt: 'e', secondsOnDay: 600, progressDelta: 2 },
      { id: 2, bookId: 6, bookTitle: 'A', medium: 'listening', device: 'ios', startedAt: 's', endedAt: 'e', secondsOnDay: 900, progressDelta: 1 },
    ],
  },
};
const fakeApi = (routes, calls = []) => async (_u, _c, _m, path) => {
  const key = path.replace('/user-statistics/', '');
  calls.push(key);
  const data = routes[key];
  return data === undefined ? { ok: false, status: 404 } : data.fail ? { ok: false, status: data.fail } : { ok: true, status: 200, data };
};

test('the activity tab is built from the "My Reading" routes', async () => {
  const api = fakeApi(myReadingRoutes);
  const o = await a.fetchOverview(api, 1, {});
  assert.deepEqual(o.snapshot, { todaySeconds: 300, lastSevenDays: 900, previousSevenDays: 0, currentStreak: 2, longestStreak: 22, completedBooksYtd: 2 });
  assert.equal(o.goal.goalBooks, 50);
  assert.equal(o.rhythm.peakHour, 21);
  assert.equal(o.rhythm.hours[21].readingSeconds, 600);
  assert.deepEqual(o.sources, [{ bucket: 'bookorbit', totalSeconds: 700 }, { bucket: 'koreader', totalSeconds: 200 }]);
  assert.equal(o.typicalSessionSeconds, 1910);
  assert.deepEqual(o.calendar.availableYears, [2024, 2026]);

  const cal = await a.fetchCalendar(api, 1, {}, 2024);
  assert.equal(cal.days.length, 366);
  assert.equal(cal.days.find(d => d.day === '2024-02-29').readingSeconds, 60);
  assert.deepEqual(cal.availableYears, [2024, 2026]);

  const day = await a.fetchDay(api, 1, {}, '2026-12-18');
  assert.equal(day.readingSeconds, 600);
  assert.deepEqual(day.sessions.map(s => [s.bookId, s.durationOnDaySeconds, s.sourceBucket]), [[5, 600, 'bookorbit']]);
});

test('a failing side route only empties its own card; a failing calendar is an error', async () => {
  const o = await a.fetchOverview(fakeApi({ ...myReadingRoutes, 'reading-rhythm?period=last-12-months': { fail: 500 } }), 1, {});
  assert.equal(o.rhythm.peakHour, null);
  assert.equal(o.snapshot.todaySeconds, 300);
  await assert.rejects(a.fetchOverview(fakeApi({ 'reading-calendar?period=last-12-months': { fail: 500 } }), 1, {}), /HTTP 500/);
});

test('an older server without those routes still uses the previous ones', async () => {
  const calls = [];
  const today = a.dayInTz(new Date(), 'UTC');
  const o = await a.fetchOverview(fakeApi({ 'daily-reading?days=3650': [{ day: today, readingSeconds: 120, eventsCount: 1 }], 'reading-pace?days=365': [{ durationSeconds: 240 }] }, calls), 991, {});
  assert.equal(o.snapshot.todaySeconds, 120);
  assert.equal(o.medianSessionSeconds, 240);
  assert.equal(o.typicalSessionSeconds, null);
  assert.ok(calls.includes('daily-reading?days=3650'));
});
