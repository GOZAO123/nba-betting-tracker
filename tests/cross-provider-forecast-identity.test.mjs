import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { forecastIdentity, identityContract, verifyCrossProviderForecastIdentity } from '../tools/cross-provider-forecast-identity.mjs';

const hour = 3600000;
const id = n => '33333333-4444-4555-8666-' + String(n).padStart(12, '0');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const cutoff = Date.now() - 1000;
  const start = cutoff + hour;
  const playerIds = { bigballs: id(1), espn: '101' };
  const eventIds = { bigballs: id(2), espn: '201' };
  const home = { bigballs: id(3), espn: '301' };
  const away = { bigballs: id(4), espn: '302' };
  const request = { contract: identityContract, cutoff, scheduledStartAt: start, seasonEndingYear: 2027,
    playerSide: 'home', phase: 'regular', playerIds, eventIds, homeTeamIds: home, awayTeamIds: away };
  const originals = new Map();
  const sources = ['bigballs', 'espn', 'authority'].flatMap(provider =>
    (provider === 'authority' ? ['bridge'] : ['bridge', 'schedule', 'roster']).map(kind => {
      const sourceRef = provider + ':' + kind;
      const bytes = Buffer.from('synthetic source artifact ' + sourceRef);
      originals.set(sourceRef, bytes);
      return { provider, sourceRef, authorityRef: provider + ':synthetic',
        observedAt: cutoff - 2000, rawSha256: hash(bytes) };
    }));
  const bridge = (ids, leagueId) => ({
    ids: { ...ids }, status: 'verified', sourceRefs: ['bigballs:bridge', 'espn:bridge', 'authority:bridge'],
    proof: leagueId ? { method: 'shared_nba_league_id', authorityRef: 'authority:synthetic',
      bigballsLeagueId: leagueId, espnLeagueId: leagueId }
      : { method: 'documented_direct_crosswalk', authorityRef: 'authority:synthetic' }
  });
  const packet = {
    contract: identityContract, status: 'verified', reviewRef: 'review:synthetic', reviewedAt: cutoff - 1000,
    sources, players: [bridge(playerIds, '999')], teams: [
      { side: 'home', ...bridge(home, '501') }, { side: 'away', ...bridge(away, '502') }
    ],
    schedules: ['bigballs', 'espn'].map(provider => ({
      provider, status: 'verified', asOf: cutoff - 3000, sourceRefs: [provider + ':schedule'],
      completeForTarget: true, candidates: [{ id: eventIds[provider], homeId: home[provider], awayId: away[provider],
        season: provider === 'bigballs' ? 2026 : 2027, phase: 'regular', scheduledStartAt: start,
        status: 'scheduled', scheduleStatus: 'confirmed', revision: 'synthetic:v1' }]
    })),
    rosters: ['bigballs', 'espn'].map(provider => ({
      provider, status: 'verified', asOf: cutoff - 3000, sourceRefs: [provider + ':roster'],
      completeForSubject: true, memberships: [{ playerId: playerIds[provider], teamId: home[provider], status: 'active' }]
    }))
  };
  function evaluate() {
    const review = Buffer.from(JSON.stringify(packet));
    return verifyCrossProviderForecastIdentity(request, { review, reviewSha256: hash(review), originals });
  }
  return { request, packet, originals, evaluate };
}

test('links the stable subject and unique scheduled target with verified current membership', () => {
  const f = fixture();
  const result = f.evaluate();
  assert.equal(result.history.subjectKey, 'bigballs:nba:player:' + id(1));
  assert.equal(result.history.verifiedPlayedUtcDay, null);
  assert.equal(result.history.actualTipOffUtc, null);
  assert.equal(result.futureTarget.events.espn.key, 'espn:nba:match:201');
  assert.equal(result.futureTarget.events.bigballs.providerSeason, 2026);
  assert.equal(result.futureTarget.memberships.espn.teamKey, 'espn:nba:team:301');
  assert.equal(result.provenance.sources.length, 7);
  assert.equal(result.authorizedForForecastFreeze, false);
  assert.equal(result.authorizedForSettlement, false);
  assert.throws(() => forecastIdentity('espn', 'player', id(1)), /Invalid provider identity/);
  assert.throws(() => forecastIdentity('bigballs', 'player', '101'), /Invalid provider identity/);
});

test('rejects name collisions, name-only proof and conflicting player identifiers', () => {
  const f = fixture();
  f.packet.players.push(structuredClone(f.packet.players[0]));
  assert.throws(f.evaluate, /Ambiguous/);
  f.packet.players.pop().name = 'Synthetic Name';
  const player = f.packet.players[0];
  player.proof.method = 'name_only';
  assert.throws(f.evaluate, /Name-only/);
  player.proof.method = 'shared_nba_league_id';
  player.proof.espnLeagueId = '998';
  assert.throws(f.evaluate, /Conflicting shared/);
  player.proof.espnLeagueId = '999';
  player.ids.espn = '102';
  assert.throws(f.evaluate, /Conflicting player/);
});

test('handles a transfer only with fresh agreeing memberships and preserves the stable player link', () => {
  const f = fixture();
  const roster = f.packet.rosters[1];
  roster.memberships[0].teamId = '302';
  assert.throws(f.evaluate, /membership conflicts/);
  f.packet.rosters[0].memberships[0].teamId = id(4);
  f.request.playerSide = 'away';
  assert.equal(f.evaluate().futureTarget.memberships.espn.teamKey, 'espn:nba:team:302');
  roster.memberships.push(structuredClone(roster.memberships[0]));
  assert.throws(f.evaluate, /ambiguous current membership/);
  roster.memberships.pop();
  roster.asOf = f.request.cutoff - 25 * hour;
  assert.throws(f.evaluate, /Stale/);
});

test('rejects other opponents or events, duplicates, season and phase mismatch, and unresolved schedules', () => {
  for (const [field, value, message] of [
    ['awayId', '303', /participants conflict/], ['id', '202', /event or participants/],
    ['season', 2026, /season, phase or schedule/], ['phase', 'postseason', /season, phase or schedule/],
    ['status', 'postponed', /unresolved reschedule/], ['scheduleStatus', 'rescheduled', /unresolved reschedule/]
  ]) {
    const f = fixture();
    f.packet.schedules[1].candidates[0][field] = value;
    assert.throws(f.evaluate, message);
  }
  const f = fixture();
  const rows = f.packet.schedules[1].candidates;
  rows.push(structuredClone(rows[0]));
  assert.throws(f.evaluate, /ambiguous target event/);
  rows.pop();
  assert.throws(() => verifyCrossProviderForecastIdentity({ ...f.request, scheduledStartAt: Date.now() - 1 }, {}),
    /Invalid prospective target scope/);
  const another = fixture();
  another.packet.teams[1].proof.bigballsLeagueId = '501';
  another.packet.teams[1].proof.espnLeagueId = '501';
  assert.throws(another.evaluate, /Duplicate shared team league identity/);
  another.request.awayTeamIds = { ...another.request.awayTeamIds, espn: '303' };
  assert.throws(another.evaluate, /conflicting team identities/);
  rows[0].scheduledStartAt += hour;
  assert.throws(f.evaluate, /unresolved reschedule/);
  f.request.scheduledStartAt += hour;
  f.packet.schedules[0].candidates[0].scheduledStartAt = f.request.scheduledStartAt;
  // A new reviewed packet may establish the confirmed revised schedule.
  for (const schedule of f.packet.schedules) schedule.candidates[0].revision = 'synthetic:v2';
  assert.equal(f.evaluate().futureTarget.scheduledStartAt, f.request.scheduledStartAt);
});

test('requires independently pinned review, exact source bytes and pre-cutoff provenance', () => {
  const f = fixture();
  const bytes = Buffer.from(JSON.stringify(f.packet));
  assert.throws(() => verifyCrossProviderForecastIdentity(f.request, {
    review: bytes, reviewSha256: '0'.repeat(64), originals: f.originals
  }), /Reviewed evidence fingerprint/);
  const receipt = f.packet.sources[0];
  const original = f.originals.get(receipt.sourceRef);
  f.originals.set(receipt.sourceRef, Buffer.from('edited'));
  assert.throws(f.evaluate, /Original evidence fingerprint/);
  f.originals.set(receipt.sourceRef, original);
  f.packet.reviewedAt = f.request.cutoff + 1;
  assert.throws(f.evaluate, /late verified review/);
  f.packet.reviewedAt = f.request.cutoff - 1;
  for (const time of [f.request.cutoff, f.request.cutoff + 1]) {
    receipt.observedAt = time;
    assert.throws(f.evaluate, /late source provenance/);
  }
  receipt.observedAt = f.request.cutoff - 2000;
  f.packet.players[0].sourceRefs = ['bigballs:bridge', 'espn:bridge'];
  assert.throws(f.evaluate, /required authority/);
});
