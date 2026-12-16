// SYNTHETIC PDFs only, built like the league's GemBox reports (clipped cells, Flate streams).
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, gzipSync, gunzipSync } from 'node:zlib';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readInjuryReport, reportStamp, fetchInjuryReport, displayName } from '../history/nba-injury-report.mjs';
import { saveOfficialInjuryReports } from '../cloud/daily-run.mjs';
import { compareReports, normName } from '../history/injury-compare.mjs';

const X = [19.1, 115.6, 196.0, 260.2, 421.0, 581.7, 662.1];
const W = [96.4, 80.4, 64.3, 160.7, 160.7, 80.4, 160.7];
const esc = s => s.replace(/([()\\])/g, '\\$1');
// One cell: a clip rectangle and its words, as GemBox draws it.
const cell = (col, y, h, text) => `q\n${X[col]} ${y} ${W[col]} ${h} re\nW* n\nBT\n/F0 -10 Tf\n${X[col] + 4} ${y + 14} Td ` +
  text.split(' ').map((w, i) => `${i ? '20 0 Td ' : ''}(${esc(w)}) Tj`).join('\n') + '\nET\nQ\n';
const title = 'BT\n/F0 -22 Tf\n289 62 Td (Injury) Tj\n66 0 Td (Report:) Tj\n82 0 Td (12/16/26) Tj\n101 0 Td (05:30) Tj\n62 0 Td (PM) Tj\nET\n';
const header = ['Game Date', 'Game Time', 'Matchup', 'Team', 'Player Name', 'Current Status', 'Reason'].map((t, c) => cell(c, 100.4, 21.3, t)).join('');

function pdf(pages) {
  const objs = [];
  const add = body => { objs.push(body); return objs.length; };
  const catalog = add(null);
  const pagesObj = add(null);
  const kids = pages.map(content => {
    const data = deflateSync(Buffer.from(content, 'latin1'));
    const c = add({ stream: data, dict: `<< /Length ${data.length} /Filter /FlateDecode >>` });
    return add(`<< /Type /Page /Parent ${pagesObj} 0 R /Contents ${c} 0 R >>`);
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map(k => `${k} 0 R`).join(' ')}] >>`;
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  objs.forEach((o, i) => {
    if (typeof o === 'string') parts.push(Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1'));
    else parts.push(Buffer.from(`${i + 1} 0 obj\n${o.dict}\nstream\n`, 'latin1'), o.stream, Buffer.from('\nendstream\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

const page1 = title + header +
  cell(0, 121.7, 44, '12/16/2026') + cell(1, 121.7, 44, '07:00 (ET)') + cell(2, 121.7, 44, 'CLE@ORL') + cell(3, 121.7, 44, 'Orlando Magic') +
  cell(4, 121.7, 22, 'Banchero, Paolo') + cell(5, 121.7, 22, 'Out') + cell(6, 121.7, 22, 'Injury/Illness - Right High Ankle') +
  cell(4, 143.7, 22, 'Udeh Jr., Ernest') + cell(5, 143.7, 22, 'Questionable') + cell(6, 143.7, 22, 'G League - Two- Way');
const page2 = title +
  cell(6, 75.4, 20, 'Sprain') +   // the last row's reason ran over the page break
  cell(1, 96.4, 22, '07:30 (ET)') + cell(2, 96.4, 22, 'DAL@BKN') + cell(3, 96.4, 22, 'Dallas Mavericks') +
  cell(4, 95.4, 23, 'Irving, Kyrie') + cell(5, 95.4, 23, 'Doubtful') + cell(6, 95.4, 23, 'Injury/Illness - Left Thumb') +
  cell(3, 118.4, 22, 'Brooklyn Nets') + cell(4, 118.4, 22, 'NOT YET SUBMITTED');

test('reads the report: carried-over game and team, page breaks, wrapped reasons, names, not submitted', () => {
  const r = readInjuryReport(pdf([page1, page2]));
  assert.equal(r.reportTime, '12/16/26 05:30 PM');
  assert.deepEqual(r.entries.map(e => [e.matchup, e.team, e.player, e.status]), [
    ['CLE@ORL', 'Orlando Magic', 'Paolo Banchero', 'Out'],
    ['CLE@ORL', 'Orlando Magic', 'Ernest Udeh Jr.', 'Questionable'],
    ['DAL@BKN', 'Dallas Mavericks', 'Kyrie Irving', 'Doubtful']]);
  assert.equal(r.entries[1].reason, 'G League - Two-Way Sprain');   // the reason that ran over the page break
  assert.equal(r.entries[2].gameTime, '07:30 (ET)');
  assert.equal(r.entries[2].gameDate, '12/16/2026');                  // carried over from the earlier row
  assert.deepEqual(r.notSubmitted.map(n => n.team), ['Brooklyn Nets']);
  assert.equal(displayName('de Larrea, Sergio'), 'Sergio de Larrea');
});

test('fails closed: an unknown status or a missing header makes the report unreadable', () => {
  assert.throws(() => readInjuryReport(pdf([page1.replace('(Questionable)', '(Maybe)')])), /Unreadable row/);
  assert.throws(() => readInjuryReport(pdf([title + cell(4, 121.7, 22, 'Doe, John')])), /No table header/);
  assert.throws(() => readInjuryReport(Buffer.from('not a pdf')), /page/i);
});

test('report slots: 15-minute grid in US Eastern time, winter and summer', () => {
  assert.equal(reportStamp(Date.parse('2026-12-15T22:30:01Z')), '2026-12-15_05_30PM');
  assert.equal(reportStamp(Date.parse('2026-12-15T22:44:59Z')), '2026-12-15_05_30PM');
  assert.equal(reportStamp(Date.parse('2026-12-15T22:30:01Z'), 2), '2026-12-15_05_00PM');
  assert.equal(reportStamp(Date.parse('2026-12-16T05:10:00Z')), '2026-12-16_12_00AM');
  assert.equal(reportStamp(Date.parse('2027-04-10T16:00:00Z')), '2027-04-10_12_00PM');   // EDT (UTC−4)
});

test('fetch steps back over missing slots and never throws', async () => {
  const urls = [];
  const good = pdf([page1]);
  const fetchImpl = async url => { urls.push(url); return url.includes('05_00PM') ? { ok: true, status: 200, arrayBuffer: async () => good } : { ok: false, status: 404 }; };
  const r = await fetchInjuryReport(Date.parse('2026-12-15T22:30:01Z'), { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.stamp, '2026-12-15_05_00PM');
  assert.equal(urls.length, 3);
  assert.match(urls[0], /^https:\/\/ak-static\.cms\.nba\.com\/referee\/injury\/Injury-Report_2026-12-15_05_30PM\.pdf$/);
  assert.deepEqual(await fetchInjuryReport(0, { fetchImpl: async () => { throw new Error('down'); } }), { ok: false, reason: 'network', stamp: reportStamp(0) });
  const bad = await fetchInjuryReport(0, { fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('<html>') }) });
  assert.equal(bad.reason, 'unreadable');
  assert.equal((await fetchInjuryReport(0, { fetchImpl: async () => ({ ok: false, status: 404 }), maxBack: 1 })).reason, 'HTTP 404');
});

test('the daily run saves one official report per recent ESPN snapshot report, once, and retries failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inj-'));
  for (const s of ['2026-12-10T11-00-01Z', '2026-12-15T22-30-01Z', '2026-12-15T23-30-02Z']) writeFileSync(join(dir, `snapshot-injuries-${s}.json.gz`), gzipSync('[]'));
  const good = pdf([page1]);
  const fetchReport = async ms => (ms === Date.parse('2026-12-15T22:30:01Z')
    ? { ok: true, stamp: reportStamp(ms), url: 'u', report: readInjuryReport(good) } : { ok: false, reason: 'HTTP 404' });
  const nowMs = Date.parse('2026-12-16T20:00:00Z');
  assert.deepEqual(await saveOfficialInjuryReports({ injuryDir: dir, nowMs, fetchReport }), { saved: 1, failed: 1 });   // 10 Dec: too old
  const saved = JSON.parse(gunzipSync(readFileSync(join(dir, 'nba-official-2026-12-15T22-30-01Z.json.gz'))));
  assert.deepEqual([saved.ok, saved.snapshotTakenAt, saved.reportSlot, saved.entries.length], [true, '2026-12-15T22:30:01Z', '2026-12-15_05_30PM', 2]);
  assert.deepEqual(await saveOfficialInjuryReports({ injuryDir: dir, nowMs, fetchReport }), { saved: 0, failed: 1 });   // saved once; the failure is retried
  assert.equal(readdirSync(dir).filter(n => n.startsWith('nba-official-')).length, 1);
});

test('comparison: out and uncertain per source, who sat, and who only one source listed', () => {
  const official = { entries: [
    { gameDate: '12/16/2026', team: 'Orlando Magic', player: 'Paolo Banchero', status: 'Out' },
    { gameDate: '12/16/2026', team: 'Orlando Magic', player: 'Ernest Udeh Jr.', status: 'Questionable' },
    { gameDate: '12/16/2026', team: 'Orlando Magic', player: 'Jett Howard', status: 'Doubtful' },
    { gameDate: '12/16/2026', team: 'Orlando Magic', player: 'Two Way', status: 'Out', reason: 'G League - Two-Way' },   // left out
    { gameDate: '12/16/2026', team: 'Dallas Mavericks', player: 'Not Tonight', status: 'Out' },   // team without lines: left out
    { gameDate: '12/17/2026', team: 'Dallas Mavericks', player: 'Kyrie Irving', status: 'Out' }], notSubmitted: [] };
  const espn = [{ name: 'Paolo Banchero', team: 'ORL', status: 'out' }, { name: 'Ernest Udeh', team: 'ORL', status: 'day-to-day' },
    { name: 'Someone Else', team: 'ORL', status: 'questionable' }, { name: 'Far Away', team: 'LAL', status: 'out' }];
  const played = new Set(['ernest udeh', 'someone else']);
  const r = compareReports({ official, espn, gameDates: new Set(['2026-12-16']), teams: new Set(['ORL']), appeared: k => played.has(k) });
  assert.deepEqual(r.official, { listedOut: 1, outButPlayed: 0, uncertain: 2, uncertainPlayed: 1, uncertainSat: 1, unknown: 0 });
  assert.deepEqual(r.espn, { listedOut: 1, outButPlayed: 0, uncertain: 2, uncertainPlayed: 2, uncertainSat: 0, unknown: 0 });
  assert.deepEqual([r.onlyOfficial, r.onlyOfficialSat, r.onlyEspn, r.onlyEspnSat], [1, 1, 1, 0]);   // Howard (sat) vs Someone Else (played)
  assert.equal(normName('Ernest Udeh Jr.'), 'ernest udeh');
});
