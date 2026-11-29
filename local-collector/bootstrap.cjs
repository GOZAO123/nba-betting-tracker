'use strict';
const {requireThat,exact} = require('./format.cjs');
const {officialCatalogueMap} = require('./reviewed/league-market-audit');
const id = x => typeof x === 'string' && /^[1-9][0-9]{0,15}$/.test(x);
const name = x => typeof x === 'string' && x.length>=2 && x.length<=100 && x.trim()===x && !/[\p{C}<>]/u.test(x);
function validateTarget(s,synthetic) {
  requireThat(exact(s,['synthetic','mode','approvedAt','expiry','start','espnApproval','eventId','teamNames','espnTeams',
    'espnAthleteId','playerTeam','playerName','family','period','bookmaker','line','side']) && s.mode==='bootstrap' &&
    s.synthetic===synthetic && s.espnApproval===false && [s.approvedAt,s.expiry,s.start].every(Number.isSafeInteger) &&
    s.expiry>s.approvedAt && s.expiry-s.approvedAt<=120000 && s.start-s.expiry>=300000 && id(s.eventId) && id(s.espnAthleteId) &&
    Array.isArray(s.espnTeams) && s.espnTeams.length===2 && s.espnTeams.every(id) && new Set(s.espnTeams).size===2 &&
    s.espnTeams.includes(s.playerTeam) && Array.isArray(s.teamNames) && s.teamNames.length===2 && s.teamNames.every(name) &&
    new Set(s.teamNames).size===2 && name(s.playerName) && s.bookmaker==='betano.pt' && s.period==='result' &&
    ['PTS','REB','AST','3PT','PR','PA','RA','PRA'].includes(s.family) && typeof s.line==='number' &&
    s.line>0 && s.line<=999.5 && s.line%1===0.5 && ['Over','Under'].includes(s.side),'BOOTSTRAP_TARGET_INVALID');
}
function fixture(scope,parsed,now) {
  const rows=Array.isArray(parsed.data)?parsed.data:parsed.data?.fixtures??parsed.data?.data;
  requireThat(Array.isArray(rows) && rows.length<=4096,'BOOTSTRAP_FIXTURE_SCHEMA');
  const found=rows.filter(r=>r?.participant1Name===scope.teamNames[0] && r.participant2Name===scope.teamNames[1] && Date.parse(r.startTime)===scope.start);
  const r=found[0];
  requireThat(found.length===1 && r.sportId===11 && r.tournamentId===132 && r.statusId===0 && r.hasOdds===true &&
    typeof r.fixtureId==='string' && /^[\w-]{1,120}$/.test(r.fixtureId) && rows.filter(x=>x?.fixtureId===r.fixtureId).length===1 &&
    [r.participant1Id,r.participant2Id].every(x=>id(String(x))) && String(r.participant1Id)!==String(r.participant2Id) &&
    Date.parse(r.updatedAt)<=now && now-Date.parse(r.updatedAt)<=900000,'BOOTSTRAP_FIXTURE_MISMATCH');
  return {fixtureId:r.fixtureId,participants:[String(r.participant1Id),String(r.participant2Id)]};
}
function market(scope,parsed) {
  const rows=Array.isArray(parsed.data)?parsed.data:parsed.data?.data;
  const {mapped,ambiguous}=officialCatalogueMap(parsed.data);
  const eligible=[...mapped].filter(([key,m])=>m.family===scope.family && m.line===scope.line && rows.some(r=>String(r.marketId)===key && r.period===scope.period));
  requireThat(eligible.length===1 && ambiguous.size===0,'BOOTSTRAP_MARKET_AMBIGUOUS');
  return eligible[0][0];
}
module.exports={validateTarget,fixture,market};
