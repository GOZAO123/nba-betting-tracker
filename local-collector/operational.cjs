'use strict';

const {requireThat} = require('./format.cjs');
const {verifyOperationalIntake} = require('./operational-intake.cjs');
const {runCredential} = require('./run-credential.cjs');
const {createHttpsCandidate} = require('./offline-https.cjs');
const {readHiddenCredential} = require('./credential-input.cjs');
const {requestProduction} = require('./node-https-boundary.cjs');
const {requireOperationalRelease} = require('./release-fence.cjs');
const {claimGenuineBoundary} = require('./state.cjs');
const {binding, catalogueMatch, observation} = require('./selection.cjs');
const bootstrap = require('./bootstrap.cjs');
const {PLANS} = require('./transport.cjs');
const {verifyAcquisition, identifyUnreviewed} = require('./source-acquisition.cjs');

async function execute(state, packet, synthetic, confirmed, {now, readHidden, request, signal: outer, acquisition = false}) {
  requireThat(state.classification === (synthetic ? 'SYNTHETIC' : 'GENUINE') &&
    confirmed === (synthetic ? (acquisition ? 'RUN SOURCE REHEARSAL' : 'RUN OPERATIONAL REHEARSAL') :
      'RUN APPROVED GENUINE TRIAL') && (!acquisition || state.releaseWorkflow),
  'OPERATIONAL_CONFIRMATION_REQUIRED');
  packet = structuredClone(packet);
  const p = (acquisition ? verifyAcquisition : verifyOperationalIntake)(packet, synthetic, now(), state.checkAuthority(packet,now()));
  const current = state.read();
  requireThat(current.status.installation === 'ENABLED' &&
    current.rows.installation[0].id === p.approval.installationId, 'OPERATIONAL_INSTALLATION_MISMATCH');
  const local = new AbortController();
  const signal = outer ? AbortSignal.any([outer, local.signal]) : local.signal;
  requireThat(!signal.aborted, 'OPERATIONAL_RUN_STOPPED');
  const id = state.reserve(p.approval.id, p.scope,
    synthetic ? 'RUN SYNTHETIC' : 'RUN APPROVED GENUINE TRIAL', p.limits, packet);
  const credential = runCredential(readHidden, signal);
  let closeWatcher = () => {};
  let timer;
  let revocationWatch;
  const initial = p.scope.mode === 'bootstrap';
  const resolved = {...p.scope,providerPlayerId:null};
  let fixtures;
  let catalogue = p.catalogue;
  let bound = p.bound;
  const requested = [];
  try {
    closeWatcher = state.watchFence(id, () => local.abort());
    if (state.watchesRelease) revocationWatch = setInterval(() => {
      try { state.checkAuthority(packet,now()); }
      catch { local.abort(); }
    },250);
    timer = setTimeout(() => local.abort(), Math.max(1, p.limits.expiresAt - now()));
    for (const [ordinal, profile] of (acquisition ? p.plan : PLANS[p.scope.mode]).entries()) {
      requireThat(!signal.aborted && now() < p.limits.expiresAt, 'OPERATIONAL_RUN_STOPPED');
      state.checkAuthority(packet,now());
      const grant = state.burn(id, ordinal, profile);
      const admission = state.prepareDetached(grant);
      const adapter = createHttpsCandidate({request(options, receive) {
        const checked=now();
        requireThat(!signal.aborted && checked<p.limits.expiresAt,'OPERATIONAL_RUN_STOPPED');
        state.checkAuthority(packet,checked);
        requested.push(profile);
        return request(profile, p.scope.start, options, receive);
      }});
      const attempt = await adapter({profile, fixtureStart: p.scope.start, admission, signal,
        captureOriginal: acquisition, getCredential: profile === 'scoreboard' ? undefined : abort => {
          state.checkAuthority(packet,now());
          return credential.copy(abort);
        }});
      if (attempt.status !== 'CONFIRMED_RESPONSE') {
        if (state.watchesRelease && state.read().status.installation !== 'SEALED') {
          state.seal(synthetic ? 'SEAL SYNTHETIC' : 'SEAL GENUINE');
        }
        return {synthetic, id, status: attempt.status, recoveryRequired: Boolean(attempt.recoveryRequired), requested};
      }
      const parsed = attempt.parsed;
      let saved;
      let sourceRecord;
      try {
        requireThat(!signal.aborted && now() < p.limits.expiresAt, 'OPERATIONAL_RUN_STOPPED');
        if (profile === 'fixtures') fixtures = parsed;
        if (profile === 'scoreboard') {
          const captured = now();
          bound = binding(p.scope, fixtures, parsed, p.mapping, captured, captured);
        }
        if (profile === 'catalogue') {
          if (initial) resolved.marketId = bootstrap.market(p.scope,parsed);
          else catalogueMatch(p.scope, parsed);
          catalogue = parsed;
        }
        if (acquisition) {
          const capturedAt = now();
          let candidate = null;
          if (initial && profile === 'fixtures') {
            candidate = bootstrap.fixture(p.scope,parsed,capturedAt);
            Object.assign(resolved,candidate);
          }
          if (initial && profile === 'catalogue') candidate = resolved.marketId;
          if (profile === 'odds') candidate = identifyUnreviewed(initial ? resolved : p.scope,catalogue,parsed,capturedAt);
          sourceRecord = {kind:'UNREVIEWED_SOURCE_EVIDENCE', synthetic, profile, capturedAt,
            raw:parsed.raw,digest:parsed.digest,candidate};
        } else if (profile === 'odds') {
          requireThat(now() - bound.capturedAt <= 300000, 'BOUND_EVIDENCE_STALE');
          saved = observation(p.scope, catalogue, parsed, bound, p.receipt, now());
        }
      } catch {
        try { state.fail(id, 'OPERATIONAL_VALIDATION_FAILED', acquisition ? null : parsed.digest); }
        catch { return {synthetic, id, status: 'AMBIGUOUS', recoveryRequired: true, requested}; }
        return {synthetic, id, status: 'RESPONSE_REJECTED', requested};
      }
      if (acquisition) state.confirmSource(id,ordinal,sourceRecord);
      else state.confirm(id, ordinal, parsed.digest, saved);
    }
    return {synthetic, id, status: acquisition ? 'UNREVIEWED_SOURCES_SAVED' : 'COMPLETE', requested};
  } catch {
    if (state.releaseWorkflow) {
      try { state.seal(synthetic ? 'SEAL SYNTHETIC' : 'SEAL GENUINE'); } catch {}
    }
    return {synthetic, id, status: 'RECOVERY_REQUIRED', requested};
  } finally {
    local.abort();
    credential.close();
    clearTimeout(timer);
    clearInterval(revocationWatch);
    closeWatcher();
  }
}

function runOperationalRehearsal(state, packet, confirmed, {request, readHidden, now = Date.now, signal} = {}) {
  requireThat(typeof request === 'function' && typeof readHidden === 'function', 'SYNTHETIC_INTERFACES_REQUIRED');
  return execute(state, packet, true, confirmed, {now, readHidden, request, signal});
}

function runGenuineTrial(state, packet, confirmed, signal, acquisition = false, capability) {
  requireOperationalRelease(capability);
  return execute(state, packet, false, confirmed, {
    now: Date.now, signal, acquisition,
    request: (profile,start,options,receive) => requestProduction(profile,start,options,receive,state,capability),
    readHidden: abort => {
      claimGenuineBoundary(state,capability,'credential');
      return readHiddenCredential(process.stdin, process.stdout, abort);
    }
  });
}

function runAcquisitionRehearsal(state, packet, confirmed, {request, readHidden, now = Date.now, signal} = {}) {
  requireThat(typeof request === 'function' && typeof readHidden === 'function', 'SYNTHETIC_INTERFACES_REQUIRED');
  return execute(state,packet,true,confirmed,{now,readHidden,request,signal,acquisition:true});
}

module.exports = {runOperationalRehearsal, runAcquisitionRehearsal, runGenuineTrial};
