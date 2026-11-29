'use strict';

const {randomUUID} = require('node:crypto');
const {parse, requireThat} = require('./format.cjs');
const {PLANS, decodeMock} = require('./transport.cjs');
const {binding, catalogueMatch, checkedPlayer, observation, signature, validateIntent} = require('./selection.cjs');

function runSynthetic(state, scenario, approved, options = {}) {
  const approval = options.approval ?? randomUUID();
  const start = options.now ?? Date.now;
  const presented = scenario.scope;
  validateIntent(presented);
  const scope = structuredClone(presented);
  requireThat(approved === 'RUN SYNTHETIC', 'OWNER_CONFIRMATION_REQUIRED');
  const mapping = structuredClone(scenario.mapping);
  const receipt = structuredClone(scenario.receipt);
  requireThat(signature(mapping) === scope.mappingRevision, 'MAPPING_MISMATCH');
  checkedPlayer(scope, receipt, mapping, start());

  let bound;
  if (scope.mode === 'bound') {
    const stored = scenario.boundBytes;
    requireThat(stored && Buffer.isBuffer(stored.fixtures) && Buffer.isBuffer(stored.scoreboard), 'BOUND_EVIDENCE_MISSING');
    const fixtures = parse(stored.fixtures, 4 << 20);
    const scoreboard = parse(stored.scoreboard, 4 << 20);
    requireThat(signature([stored.capturedAt, fixtures.digest, scoreboard.digest]) === scope.boundDigest,
      'BOUND_EVIDENCE_DIGEST');
    bound = binding(scope, fixtures, scoreboard, mapping, start(), stored.capturedAt);
  }

  const op = state.reserve(approval, scope, approved);
  options.onReserved?.(op);
  const calls = [];
  let fixtures;
  let catalogue;
  for (const [ordinal, profile] of PLANS[scope.mode].entries()) {
    const authorization = state.burn(op, ordinal, profile);
    let parsed;
    let result;
    try {
      const {response, ticket} = state.dispatchMock(authorization, admission => {
        calls.push(profile);
        return {response: scenario.response(profile), ticket: admission};
      });
      parsed = decodeMock(profile, scope.start, response, ticket.budgetMs, response?.elapsedMs);
      if (profile === 'fixtures') fixtures = parsed;
      if (profile === 'scoreboard') bound = binding(scope, fixtures, parsed, mapping, start(), start());
      if (profile === 'catalogue') {
        catalogueMatch(scope, parsed);
        catalogue = parsed;
      }
      if (profile === 'odds') result = observation(scope, catalogue, parsed, bound, receipt, start());
    } catch (error) {
      let terminal;
      try { terminal = state.fail(op, error.code === 'MOCK_DEADLINE' ? 'MOCK_TIMEOUT' : 'MOCK_RESULT_INVALID',
        parsed?.digest ?? null); } catch {}
      return {synthetic: true, operation: op, status: terminal?.status ?? 'RECOVERY_REQUIRED', calls};
    }
    options.onResponse?.(profile);
    state.confirm(op, ordinal, parsed.digest, result);
  }
  return {synthetic: true, operation: op, status: 'COMPLETE', calls};
}

module.exports = {runSynthetic};
