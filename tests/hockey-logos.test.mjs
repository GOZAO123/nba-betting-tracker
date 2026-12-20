// SYNTHETIC only: fake api-sports answers, no key, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchTeam, fit, fillLogos, updateLogos, sourceLogos } from '../hockey/logos.mjs';
import { parseNhlGame, parseShlGame, logoUrl } from '../hockey/sources.mjs';

const CZ = [{ id: 134, name: 'Sparta Prague' }, { id: 135, name: 'Trinec' }, { id: 140, name: 'Kometa Brno' }, { id: 141, name: 'Hradec Kralove' },
  { id: 142, name: 'Mlada Boleslav' }, { id: 143, name: 'Ceske Budejovice' }, { id: 144, name: 'Plzen' }, { id: 145, name: 'Vitkovice' }].map(t => ({ ...t, logo: `https://media.api-sports.io/hockey/teams/${t.id}.png` }));

test('our league names match api-sports names, accents and abbreviations included', () => {
  for (const [ours, theirs] of [['Hr. Králové', 'Hradec Kralove'], ['Ml. Boleslav', 'Mlada Boleslav'], ['Č. Budějovice', 'Ceske Budejovice'],
    ['Kometa', 'Kometa Brno'], ['Sparta', 'Sparta Prague'], ['Třinec', 'Trinec'], ['Plzeň', 'Plzen'], ['Vítkovice', 'Vitkovice']]) {
    assert.equal(matchTeam('CZ', ours, CZ)?.name, theirs, ours);
  }
  assert.equal(matchTeam('CZ', 'Litvínov', CZ), null);                       // not in the list: no guess
  assert.ok(fit('Pinguins Bremerhaven', 'Fischtown Pinguins') >= 0.5);
  assert.equal(matchTeam('DEL', 'Krefeld Pinguine', [{ id: 1, name: 'Fischtown Pinguins', logo: 'https://x/1.png' }]), null);   // no false match
});

test('fillLogos uses one team list per league and one search for a team missing from it', async () => {
  const calls = [];
  const api = async path => {
    calls.push(path);
    if (path.startsWith('/teams?league=10')) return { response: CZ };
    if (path.startsWith('/teams?search=litvinov')) return { response: [{ id: 150, name: 'Litvinov', logo: 'https://media.api-sports.io/hockey/teams/150.png', national: false }] };
    return { response: [] };
  };
  const res = await fillLogos({ teamsByLeague: { CZ: ['Kometa', 'Litvínov', 'Sparta', 'Nowhere Town'] }, api });
  assert.deepEqual(calls, ['/teams?league=10&season=2024', '/teams?search=litvinov', '/teams?search=nowhere']);
  assert.equal(matchTeam('Liiga', 'HIFK', [{ id: 7, name: 'IFK Helsinki', logo: 'https://e.test/7.png' }])?.id, 7, 'second alternative name');
  assert.equal(matchTeam('ICEHL', 'HC Falkensteiner Pustertal', [{ id: 8, name: 'HC Val Pusteria', logo: 'https://e.test/8.png' }])?.id, 8);
  assert.equal(res.logos['CZ|Litvínov'].id, 150);
  assert.equal(res.logos['CZ|Kometa'].url, 'https://media.api-sports.io/hockey/teams/140.png');
  assert.deepEqual(res.missing, ['CZ|Nowhere Town']);
  const capped = await fillLogos({ teamsByLeague: { CZ: ['Kometa'], DEL: ['Kölner Haie'] }, api, maxRequests: 1 });
  assert.equal(capped.requests, 1);
  assert.deepEqual(capped.missing, ['DEL|Kölner Haie']);
});

test('NHL and SHL schedules give logos; only https links are kept', () => {
  const nhl = parseNhlGame({ id: 1, gameType: 2, gameState: 'FUT', startTimeUTC: '2026-12-21T00:00:00Z',
    homeTeam: { abbrev: 'BOS', logo: 'https://example.test/BOS_light.svg', darkLogo: 'https://example.test/BOS_dark.svg' },
    awayTeam: { abbrev: 'TOR', logo: 'javascript:alert(1)' } });
  assert.equal(nhl.homeLogo, 'https://example.test/BOS_dark.svg');
  assert.equal(nhl.awayLogo, null);
  const shl = parseShlGame({ uuid: 'u1', rawStartDateTime: '2026-12-21T17:00:00Z', state: 'pre-game',
    homeTeamInfo: { names: { long: 'HV71' }, icon: 'https://sportality.cdn.s8y.se/team-logos/hv711_hv71.svg' }, awayTeamInfo: { names: { long: 'Frölunda HC' } } });
  assert.equal(shl.homeLogo, 'https://sportality.cdn.s8y.se/team-logos/hv711_hv71.svg');
  assert.deepEqual(sourceLogos([nhl, shl]), { 'NHL|BOS': 'https://example.test/BOS_dark.svg', 'SHL|HV71': 'https://sportality.cdn.s8y.se/team-logos/hv711_hv71.svg' });
  assert.equal(logoUrl('http://insecure/x.png'), null);
});

test('updateLogos: schedule logos always, api-sports only for missing teams, unmatched retried after a week', async () => {
  const now = Date.parse('2026-12-20T09:00:00Z');
  const games = [{ league: 'NHL', home: 'BOS', away: 'TOR', homeLogo: 'https://e.test/bos.svg', awayLogo: null, startMs: now },
    { league: 'CZ', home: 'Kometa', away: 'Nowhere Town', startMs: now - 86400000 }];
  let requests = 0;
  const fetchImpl = async url => { requests++; return { json: async () => (url.includes('league=10') ? { response: CZ } : { response: [] }) }; };
  const first = await updateLogos({ saved: null, games, now, apiKey: 'SYNTHETIC', fetchImpl, wait: async () => {} });
  assert.equal(first.forApp['NHL|BOS'], 'https://e.test/bos.svg');
  assert.equal(first.forApp['CZ|Kometa'], 'https://media.api-sports.io/hockey/teams/140.png');
  assert.equal(first.file.tried['CZ|Nowhere Town'], '2026-12-20');
  assert.equal(requests, 2);
  const again = await updateLogos({ saved: first.file, games, now: now + 86400000, apiKey: 'SYNTHETIC', fetchImpl, wait: async () => {} });
  assert.equal(requests, 2, 'nothing asked the next day');
  assert.equal(again.changed, false);
  await updateLogos({ saved: first.file, games, now: now + 8 * 86400000, apiKey: 'SYNTHETIC', fetchImpl, wait: async () => {} });
  assert.ok(requests > 2, 'asked again after a week');
  const noKey = await updateLogos({ saved: null, games, now, apiKey: '', fetchImpl: async () => { throw new Error('no requests without a key'); } });
  assert.equal(noKey.forApp['NHL|BOS'], 'https://e.test/bos.svg');
});

test('youth and women teams never match; an exact name wins a tie; a bad saved match is dropped once', async () => {
  const offered = [{ id: 1, name: 'HIFK U20', logo: 'https://e.test/1.png' }, { id: 2, name: 'HIFK', logo: 'https://e.test/2.png' }, { id: 3, name: 'HIFK Women', logo: 'https://e.test/3.png' }];
  assert.equal(matchTeam('Liiga', 'HIFK', offered)?.id, 2);
  assert.equal(matchTeam('ICEHL', 'HC Falkensteiner Pustertal', [{ id: 9, name: 'Pustertal Junior', logo: 'https://e.test/9.png' }]), null);
  assert.equal(matchTeam('ICEHL', 'HC Falkensteiner Pustertal', [{ id: 9, name: 'Pustertal Junior', logo: 'https://e.test/9.png' }, { id: 10, name: 'Pustertal Wolfe', logo: 'https://e.test/10.png' }])?.id, 10);
  const saved = { schemaVersion: 1, logos: { 'ICEHL|HC Falkensteiner Pustertal': { url: 'https://e.test/9.png', from: 'api-sports', id: 9, name: 'Pustertal Junior' },
    'CZ|Kometa': { url: 'https://e.test/140.png', from: 'api-sports', id: 140, name: 'Kometa Brno' } }, tried: { 'Liiga|HIFK': '2026-12-20' } };
  const res = await updateLogos({ saved, games: [], now: Date.parse('2026-12-20T10:00:00Z') });
  assert.equal(res.file.logos['ICEHL|HC Falkensteiner Pustertal'], undefined);
  assert.equal(res.file.logos['CZ|Kometa'].id, 140);
  assert.deepEqual(res.file.tried, {});
  assert.equal(res.file.matchVersion, 3);
  const again = await updateLogos({ saved: res.file, games: [], now: Date.parse('2026-12-20T11:00:00Z') });
  assert.equal(again.changed, false);
});
