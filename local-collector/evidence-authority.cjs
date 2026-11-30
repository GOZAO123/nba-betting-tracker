'use strict';
const path=require('node:path');
const {privateFolder,stateName,genuineStateName}=require('./windows-acl.cjs');
const {requireThat,exact,sha,readBounded,parse} = require('./format.cjs');
const {signature} = require('./selection.cjs');
const subjects = Object.freeze(['cutoff','isolation','custody','metering','allowance','carryIn','externalExposure','architecture','owner','operation','scoreboard','roster']);
function verifyAuthority(trust,p,synthetic,installation,now) {
  requireThat(typeof trust?.current === 'function','AUTHORITY_UNPROVISIONED');
  const {pin,manifest:m,files} = trust.current();
  const ns = synthetic ? 'SYNTHETIC_REHEARSAL' : 'OWNER_REVIEWED_GENUINE';
  requireThat(m && signature(m) === pin && exact(m,['version','namespace','installation','release','operation','packet','expires','sources','cutoff']) &&
    (m.version === 2 || (synthetic && !trust.requireCaptureTimes && m.version === 1)) && m.namespace === ns && p.class === ns && p.cutover.class === ns &&
    p.cutover.policy === 'PERSISTENT_CREDENTIAL_ISOLATION_V1' &&
    m.installation === installation && p.approval.installationId === installation &&
    /^[a-f0-9]{40}$/.test(trust.release) && m.release === trust.release &&
    m.operation === p.approval.id && m.packet === signature(p) && m.expires === p.scope.expiry &&
    now >= p.scope.approvedAt && now < m.expires && exact(m.sources,subjects) && exact(files,subjects),'AUTHORITY_REJECTED');
  for (const subject of subjects) {
    const e = m.sources[subject];
    const fields = ['origin','digest','reviewedAt'];
    if (m.version === 2) fields.push('capturedAt');
    requireThat(exact(e,fields) && Number.isSafeInteger(e.reviewedAt) && e.reviewedAt>=0 &&
      e.reviewedAt<=p.scope.approvedAt && (subject==='cutoff' || now-e.reviewedAt<900000) && typeof e.origin === 'string' && /^[a-zA-Z0-9._:/-]{6,160}$/.test(e.origin) &&
      Buffer.isBuffer(files[subject]) && files[subject].length > 0 && files[subject].length <= (4<<20) &&
      sha(files[subject]) === e.digest,'AUTHORITY_SOURCE_MISMATCH');
    if (m.version === 2) {
      requireThat(Number.isSafeInteger(e.capturedAt) && e.capturedAt >= 0 && e.capturedAt <= e.reviewedAt &&
        (subject === 'cutoff' || now - e.capturedAt < (subject === 'scoreboard' ? 300000 : 900000)),
        'AUTHORITY_CAPTURE_TIME_INVALID');
    }
  }
  const c = p.cutover, h = c.history;
  requireThat(exact(h,['account','class','earliest','latest','event','provenance','invalidated','providerDigest','reviewRef','ownerRef']) &&
    ['account','provenance','reviewRef','ownerRef'].every(k=>typeof h[k]==='string' && /^[a-zA-Z0-9._:/-]{6,160}$/.test(h[k])) &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(h.event) && m.cutoff === signature(h) && h.class === ns && h.invalidated === true &&
    Number.isSafeInteger(h.earliest) && Number.isSafeInteger(h.latest) && h.earliest >= 0 && h.earliest <= h.latest &&
    h.latest <= (m.sources.cutoff.capturedAt ?? m.sources.cutoff.reviewedAt) && h.latest <= c.verifiedAt && h.providerDigest === m.sources.cutoff.digest &&
    c.snapshot.reviewDigest === m.sources.isolation.digest && c.quota.meteringEvidence === m.sources.metering.digest &&
    c.quota.reconciliation === m.sources.carryIn.digest && p.subscription.evidenceDigest === m.sources.allowance.digest &&
    c.acceptance.architectureReview === m.sources.architecture.digest && c.acceptance.ownerAcceptance === m.sources.owner.digest &&
    m.sources.owner.digest !== m.sources.architecture.digest,'AUTHORITY_PROVENANCE_MISMATCH');
  // Reviewed accounting records must agree with the admission values.
  const usage = c.quota.usage;
  const carryIn = parse(files.carryIn,4<<20).data;
  const exposure = parse(files.externalExposure,4<<20).data;
  const allowance = parse(files.allowance,4<<20).data;
  const observedAt = m.sources.allowance.capturedAt ?? m.sources.allowance.reviewedAt;
  requireThat(usage && signature(carryIn) === signature(usage) &&
    usage.exposureEvidence === m.sources.externalExposure.digest &&
    exact(exposure,['day','period','baselineAt','observedAt','baselineCarryIn','localDebitsBeforeBaseline','reviewedExternalDebits']) &&
    ['day','period','baselineAt','observedAt','baselineCarryIn','localDebitsBeforeBaseline','reviewedExternalDebits'].every(key=>exposure[key] === usage[key]) &&
    usage.observedAt === observedAt && usage.observedAt <= m.sources.carryIn.reviewedAt &&
    usage.observedAt <= m.sources.externalExposure.reviewedAt &&
    exact(allowance,['period','dayStartAt','dayStartUsed','checkedAt','renewalAt','used','remaining']) &&
    allowance.dayStartAt === Date.parse(usage.day + 'T00:00:00.000Z') &&
    allowance.dayStartUsed === usage.dayStartUsed && allowance.period === usage.period && allowance.checkedAt === p.subscription.checkedAt &&
    allowance.renewalAt === p.subscription.renewalAt && allowance.used === usage.observedUsed &&
    allowance.remaining === p.subscription.remaining,'AUTHORITY_ACCOUNTING_MISMATCH');
  if (p.scope.mode==='bootstrap') {
    const s=p.scope, board=JSON.parse(files.scoreboard), roster=JSON.parse(files.roster);
    const events=board.events.filter(e=>e.id===s.eventId);
    const game=events[0];
    requireThat(events.length===1 && Date.parse(game.date)===s.start && game.status?.type?.state==='pre' && game.status.type.completed===false &&
      game.competitions.length===1 && game.competitions[0].competitors.length===2 &&
      s.espnTeams.every((id,i)=>game.competitions[0].competitors.some(c=>c.team.id===id &&
        c.team.displayName===s.teamNames[i] && c.homeAway===['home','away'][i])) &&
      roster.teamId===s.playerTeam && roster.athletes.filter(a=>a.id===s.espnAthleteId).length===1 &&
      roster.athletes.some(a=>a.id===s.espnAthleteId && a.displayName===s.playerName),'AUTHORITY_ESPN_MISMATCH');
  }
  const token={};
  grants.set(token,{cutoff:m.cutoff,cutover:signature(c),scope:signature(p.scope),approval:signature(p.approval),namespace:ns});
  return token;
}
const grants=new WeakMap();
function cutoffFor(token,c,scope,approval,synthetic) {
  const g=grants.get(token);
  requireThat(g && g.namespace===(synthetic?'SYNTHETIC_REHEARSAL':'OWNER_REVIEWED_GENUINE') &&
    g.cutover===signature(c) && g.scope===signature(scope) && g.approval===signature(approval),'AUTHORITY_REJECTED');
  return g.cutoff;
}
// The reviewed launcher chooses the custody directory and its measured release
// identity. Neither value is taken from the evidence packet.
function localAuthority(folder,release) {
  requireThat(path.isAbsolute(folder) && /^[a-f0-9]{40}$/.test(release),'INVALID_AUTHORITY_LOCATION');
  const readJson=(name,limit)=>parse(readBounded(path.join(folder,name),limit),limit).data;
  return Object.freeze({release,current() {
    privateFolder('Verify',folder);
    const active=readJson('authority-active.json',4096);
    requireThat(exact(active,['pin']) && typeof active.pin==='string' && /^[a-f0-9]{64}$/.test(active.pin),'AUTHORITY_REVOKED');
    const manifest=readJson('authority-'+active.pin+'.json',65536);
    requireThat(((path.basename(folder)===stateName && manifest.namespace==='SYNTHETIC_REHEARSAL') ||
      (path.basename(folder)===genuineStateName && manifest.namespace==='OWNER_REVIEWED_GENUINE')) &&
      signature(manifest)===active.pin && exact(manifest.sources,subjects),'AUTHORITY_REJECTED');
    const files={};
    for(const name of subjects) {
      const digest=manifest.sources[name]?.digest;
      requireThat(typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest),'INVALID_AUTHORITY_SOURCE');
      files[name]=readBounded(path.join(folder,'authority-source-'+digest+'.json'),4<<20);
    }
    return {pin:active.pin,manifest,files};
  }});
}
module.exports = {verifyAuthority,subjects,cutoffFor,localAuthority};
