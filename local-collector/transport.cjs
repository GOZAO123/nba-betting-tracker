'use strict';

const {parse, requireThat} = require('./format.cjs');

const PROFILES = Object.freeze({
  fixtures: Object.freeze(['https://api.oddspapi.io/v4/fixtures?sportId=11&tournamentId=132&language=en&statusId=0&hasOdds=true&bookmakers=betano.pt', 4 << 20, 35000]),
  scoreboard: Object.freeze(['https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=', 4 << 20, 12000]),
  catalogue: Object.freeze(['https://api.oddspapi.io/v4/markets?language=en', 32 << 20, 35000]),
  odds: Object.freeze(['https://api.oddspapi.io/v4/odds-by-tournaments?tournamentIds=132&bookmaker=betano.pt&language=en&verbosity=3', 12 << 20, 35000])
});
const PLANS = Object.freeze({
  fresh: Object.freeze(['fixtures', 'scoreboard', 'catalogue', 'odds']),
  bound: Object.freeze(['catalogue', 'odds'])
});

function target(profile, start) {
  requireThat(Object.hasOwn(PROFILES, profile), 'UNKNOWN_PROFILE');
  const [url] = PROFILES[profile];
  if (profile !== 'scoreboard') return url;
  requireThat(Number.isSafeInteger(start), 'INVALID_SCOREBOARD_WINDOW');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(start);
  const day = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)?.value ?? '').join('');
  requireThat(/^\d{8}$/.test(day), 'INVALID_SCOREBOARD_WINDOW');
  return url + day;
}

// This adapter receives synthetic response envelopes. There is no HTTP implementation.
function decodeMock(profile, start, response, budgetMs, elapsedMs) {
  const expected = target(profile, start);
  const [, cap, timeoutMs] = PROFILES[profile];
  requireThat(Number.isFinite(elapsedMs) && elapsedMs >= 0 &&
    elapsedMs < Math.min(timeoutMs, budgetMs), 'MOCK_DEADLINE');
  requireThat(response?.url === expected && response.redirected === false &&
    response.synthetic === true && response.method === 'GET' &&
    Number.isInteger(response.status) && response.status >= 200 && response.status < 300 &&
    response.proxy === false && response.retries === 0 && response.tlsVerified === true &&
    /^application\/(?:[a-z0-9._-]+\+)?json(?:; *charset=utf-8)?$/i.test(response.type),
  'UNSAFE_MOCK_RESPONSE');
  requireThat(Buffer.isBuffer(response.body) && response.body.length <= cap, 'MOCK_RESPONSE_LIMIT');
  for (const marker of ['fake-52d71-secret-', 'apiKey=', 'Bearer ']) {
    requireThat(!response.body.includes(marker), 'UNSAFE_MOCK_PAYLOAD');
  }
  const parsed = parse(response.body, cap);
  // Fail on escaped or percent-encoded credential echoes as well as raw markers.
  const pending = [parsed.data];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string') {
      const decoded = current.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      requireThat(!/fake-52d71-secret-|apiKey=|Bearer /i.test(decoded), 'UNSAFE_MOCK_PAYLOAD');
    } else if (current && typeof current === 'object') {
      for (const key of Object.keys(current)) {
        requireThat(!/^(?:apikey|authorization|password|credential|secret|token)$/i.test(key), 'UNSAFE_MOCK_PAYLOAD');
        pending.push(current[key], key);
      }
    }
  }
  return parsed;
}
function profileLimits(profile) {
  requireThat(Object.hasOwn(PROFILES, profile), 'UNKNOWN_PROFILE');
  return PROFILES[profile].slice(1);
}

module.exports = {PLANS, decodeMock, profileLimits, target};
