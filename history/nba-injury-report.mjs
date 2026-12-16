// The NBA's official injury report (NBA-44), read from its PDF with no extra tools.
//
// The league publishes the report as a PDF about every 15 minutes, at
//   https://ak-static.cms.nba.com/referee/injury/Injury-Report_<YYYY-MM-DD>_<hh>_<mm><AM|PM>.pdf
// (US Eastern time). The PDFs are built by GemBox.Document: plain WinAnsi fonts, Flate-compressed
// page streams, and every table cell drawn inside its own clipping rectangle. So a cell's words
// are the text drawn while that cell's clip is active, and a row is the cells sharing a top edge.
//
// Fails closed: anything unexpected (no table header, an unknown status, a row without a player)
// makes the whole report unreadable. It is then recorded as missing, never guessed.

import { inflateSync } from 'node:zlib';

export const REPORT_BASE = 'https://ak-static.cms.nba.com/referee/injury/Injury-Report_';
export const STATUSES = new Set(['Out', 'Doubtful', 'Questionable', 'Probable', 'Available']);
const COLUMNS = ['gameDate', 'gameTime', 'matchup', 'team', 'player', 'status', 'reason'];

// ET wall-clock parts of a UTC moment.
function etParts(ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h12' }).formatToParts(new Date(ms));
  const get = t => parts.find(p => p.type === t)?.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: get('hour'), minute: get('minute'), ampm: get('dayPeriod').toUpperCase() };
}

// The report slot at or before a moment (15-minute grid, ET), or `back` slots before that.
export function reportStamp(ms, back = 0) {
  const p = etParts(Math.floor(ms / 900000) * 900000 - back * 900000);
  return `${p.date}_${p.hour.padStart(2, '0')}_${p.minute}${p.ampm}`;
}
export const reportUrl = stamp => `${REPORT_BASE}${stamp}.pdf`;

// --- PDF objects -------------------------------------------------------------------------

// Every "N 0 obj ... endobj" with its dictionary text and, for streams, the inflated bytes.
export function pdfObjects(bytes) {
  const text = bytes.toString('latin1');
  const objects = new Map();
  const re = /(\d+) 0 obj\b/g;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length;
    const end = text.indexOf('endobj', start);
    if (end < 0) break;
    const body = text.slice(start, end);
    const s = body.indexOf('stream');
    if (s < 0) { objects.set(Number(m[1]), { dict: body, stream: null }); re.lastIndex = end; continue; }
    const dict = body.slice(0, s);
    const length = Number(dict.match(/\/Length (\d+)/)?.[1]);
    let dataStart = start + s + 'stream'.length;
    if (text[dataStart] === '\r') dataStart += 1;
    if (text[dataStart] === '\n') dataStart += 1;
    let data = bytes.subarray(dataStart, dataStart + length);
    if (/\/FlateDecode/.test(dict)) data = inflateSync(data);
    objects.set(Number(m[1]), { dict, stream: data });
    re.lastIndex = end;
  }
  return objects;
}

// Page content streams in page order (Pages → Kids → Contents).
export function pageContents(objects) {
  const catalog = [...objects.values()].find(o => /\/Type\s*\/Catalog/.test(o.dict));
  const pagesRef = Number(catalog?.dict.match(/\/Pages (\d+) 0 R/)?.[1]);
  const kids = objects.get(pagesRef)?.dict.match(/\/Kids\s*\[([^\]]*)\]/)?.[1];
  if (!kids) throw new Error('No page list.');
  return [...kids.matchAll(/(\d+) 0 R/g)].map(k => {
    const page = objects.get(Number(k[1]))?.dict ?? '';
    const contents = page.match(/\/Contents\s*(\[[^\]]*\]|\d+ 0 R)/)?.[1] ?? '';
    return [...contents.matchAll(/(\d+) 0 R/g)].map(r => objects.get(Number(r[1]))?.stream?.toString('latin1') ?? '').join('\n');
  });
}

// --- Page content: cells -------------------------------------------------------------------

function readString(src, i) {
  let depth = 1;
  let out = '';
  for (i += 1; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const oct = src.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0];
      if (oct) { out += String.fromCharCode(parseInt(oct, 8)); i += oct.length; }
      else { const n = src[i + 1]; out += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[n] ?? n; i += 1; }
    } else if (c === '(') { depth += 1; out += c; }
    else if (c === ')') { depth -= 1; if (depth === 0) return [out, i + 1]; out += c; }
    else out += c;
  }
  throw new Error('Unterminated string.');
}

function* tokens(src) {
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '%') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (c === '(') { const [s, next] = readString(src, i); yield { str: s }; i = next; continue; }
    if (c === '[' || c === ']') { yield c; i += 1; continue; }
    if (c === '<') { const end = src.indexOf('>', i); yield { hex: src.slice(i + 1, end) }; i = end + 1; continue; }
    const m = src.slice(i).match(/^(\/[^\s/[\]()<>%]+|[+-]?\d*\.?\d+|[A-Za-z*'"]+)/);
    if (!m) { i += 1; continue; }
    yield m[0];
    i += m[0].length;
  }
}

// Each clipping rectangle on the page with the words drawn inside it, in drawing order.
export function pageCells(content) {
  const cells = new Map();
  const stack = [];
  let clip = null;
  let lastRect = null;
  let operands = [];
  let pos = [0, 0];
  let inArray = null;
  for (const tok of tokens(content)) {
    if (tok === '[') { inArray = []; continue; }
    if (tok === ']') { operands.push({ array: inArray }); inArray = null; continue; }
    if (inArray) { inArray.push(tok); continue; }
    if (typeof tok === 'object' || /^[/+\-.\d]/.test(tok)) { operands.push(tok); continue; }
    const num = k => Number(operands.at(k));
    switch (tok) {
      case 'q': stack.push(clip); break;
      case 'Q': clip = stack.length ? stack.pop() : null; break;
      case 're': lastRect = [num(-4), num(-3), num(-2), num(-1)]; break;
      case 'W': case 'W*': if (lastRect) clip = lastRect; break;
      case 'BT': pos = [0, 0]; break;
      case 'Td': case 'TD': pos = [pos[0] + num(-2), pos[1] + num(-1)]; break;
      case 'Tm': pos = [num(-2), num(-1)]; break;
      case 'Tj': case "'": case '"': {
        const s = operands.at(-1)?.str;
        if (s !== undefined && clip) add(clip, s);
        break;
      }
      case 'TJ': {
        const arr = operands.at(-1)?.array ?? [];
        const s = arr.filter(x => typeof x === 'object' && x.str !== undefined).map(x => x.str).join('');
        if (clip && s) add(clip, s);
        break;
      }
      default: break;
    }
    operands = [];
  }
  function add(rect, s) {
    const key = rect.map(v => v.toFixed(2)).join(',');
    const cell = cells.get(key) ?? { x: rect[0], y: rect[1], w: rect[2], h: rect[3], words: [] };
    cell.words.push(s);
    cells.set(key, cell);
  }
  return [...cells.values()].map(c => ({ ...c, text: c.words.join(' ').replace(/\s+/g, ' ').trim() }));
}

// --- Table ---------------------------------------------------------------------------------

// "Udeh Jr., Ernest" -> "Ernest Udeh Jr."
export const displayName = name => {
  const i = name.indexOf(',');
  return i > 0 ? `${name.slice(i + 1).trim()} ${name.slice(0, i).trim()}` : name.trim();
};

// The table's column edges, from the header row (only the first page has one).
export function tableColumns(cells) {
  const header = cells.find(c => c.text === 'Player Name');
  if (!header) return null;
  const headerCells = cells.filter(c => Math.abs(c.y - header.y) < 0.5).sort((a, b) => a.x - b.x);
  const names = headerCells.map(c => c.text);
  const expected = ['Game Date', 'Game Time', 'Matchup', 'Team', 'Player Name', 'Current Status', 'Reason'];
  if (names.join('|') !== expected.join('|')) throw new Error(`Unexpected table header: ${names.join(' | ')}`);
  return { headerY: header.y, edges: headerCells.map(c => c.x) };
}

// Rows of one page: [{ gameDate, gameTime, matchup, team, player, status, reason }] (raw text).
// `columns` from tableColumns(); on pages without a header, rows start below the page title.
export function pageRows(cells, columns, { headerY = null } = {}) {
  const columnOf = cell => {
    const i = columns.edges.findIndex((x, k) => cell.x >= x - 0.5 && (k === columns.edges.length - 1 || cell.x < columns.edges[k + 1] - 0.5));
    return i < 0 ? null : COLUMNS[i];
  };
  // A row is the cells whose top edges are within 2 points: merged game and team cells start at
  // their first row's top, but at the top of a page they can be clipped about 1 point lower.
  const usable = cells.filter(c => c.text && !/^Injury Report:/.test(c.text) && !/^Page \d+ of \d+$/.test(c.text)
    && (headerY === null || c.y > headerY + 0.5) && columnOf(c)).sort((a, b) => a.y - b.y || a.x - b.x);
  const rows = [];
  for (const c of usable) {
    let row = rows.at(-1);
    if (!row || c.y - row.y > 2) { row = { y: c.y }; rows.push(row); }
    const col = columnOf(c);
    row[col] = row[col] ? `${row[col]} ${c.text}` : c.text;
  }
  return rows;
}

const tidy = t => (t ? t.replace(/(\w)- (?=\w)/g, '$1-').replace(/\s+/g, ' ').trim() : t);

// The whole report: { reportTime, entries, notSubmitted }. Throws when anything is unexpected.
export function readInjuryReport(bytes) {
  const pages = pageContents(pdfObjects(bytes));
  if (!pages.length) throw new Error('No pages.');
  let reportTime = null;
  let columns = null;
  const entries = [];
  const notSubmitted = [];
  const carry = { gameDate: null, gameTime: null, matchup: null, team: null };
  for (const content of pages) {
    const title = content.match(/\(Injury\)\s*Tj[\s\S]{0,80}?\(Report:\)\s*Tj[\s\S]{0,60}?\((\d\d\/\d\d\/\d\d)\)\s*Tj[\s\S]{0,60}?\((\d\d:\d\d)\)\s*Tj[\s\S]{0,60}?\((AM|PM)\)/);
    if (title && !reportTime) reportTime = `${title[1]} ${title[2]} ${title[3]}`;
    const cells = pageCells(content);
    const header = tableColumns(cells);
    if (header) columns = header;
    if (!columns) throw new Error('No table header before the first rows.');
    const rows = pageRows(cells, columns, { headerY: header ? header.headerY : null });
    for (const r of rows) {
      for (const k of ['player', 'status', 'reason', 'team', 'matchup']) r[k] = tidy(r[k]);
      // A reason that ran over the page break: only the reason column, at the top of a page.
      if (!r.player && !r.status && !r.team && !r.matchup && !r.gameDate && r.reason && entries.length) {
        const prev = entries.at(-1);
        prev.reason = prev.reason ? `${prev.reason} ${r.reason}` : r.reason;
        continue;
      }
      for (const k of Object.keys(carry)) if (r[k]) carry[k] = r[k];
      const all = [r.player, r.status, r.reason].filter(Boolean).join(' ');
      if (/NOT YET SUBMITTED/i.test(all)) { notSubmitted.push({ ...carry }); continue; }
      if (!r.player || !STATUSES.has(r.status)) throw new Error(`Unreadable row: ${JSON.stringify(r)}`);
      if (!carry.team || !carry.matchup || !carry.gameDate) throw new Error('A player row before any game or team.');
      entries.push({ gameDate: carry.gameDate, gameTime: carry.gameTime, matchup: carry.matchup, team: carry.team,
        player: displayName(r.player), status: r.status, reason: r.reason ?? null });
    }
  }
  if (!reportTime) throw new Error('No report time.');
  if (!entries.length && !notSubmitted.length) throw new Error('No rows.');
  return { reportTime, entries, notSubmitted };
}

// Fetch the report at or before a moment, stepping back up to `maxBack` slots when a slot is
// missing. Returns { ok, stamp, url, report } or { ok: false, reason }. Never throws.
export async function fetchInjuryReport(ms, { fetchImpl = fetch, maxBack = 4 } = {}) {
  let last = 'not found';
  for (let back = 0; back <= maxBack; back++) {
    const stamp = reportStamp(ms, back);
    const url = reportUrl(stamp);
    let response;
    try { response = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0 (nba-betting-tracker research)' } }); }
    catch { return { ok: false, reason: 'network', stamp }; }
    if (response.status === 404 || response.status === 403) { last = `HTTP ${response.status}`; continue; }
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}`, stamp };
    const bytes = Buffer.from(await response.arrayBuffer());
    try { return { ok: true, stamp, url, bytes: bytes.length, report: readInjuryReport(bytes) }; }
    catch (error) { return { ok: false, reason: 'unreadable', detail: String(error.message).slice(0, 200), stamp, bytes: bytes.length }; }
  }
  return { ok: false, reason: last };
}
