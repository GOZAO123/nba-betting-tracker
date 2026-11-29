'use strict';

// Extracted pure sanitizer. See source-reuse.json.
const ID=/^[1-9][0-9]{0,15}$/;
const UTC=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const MAX_EVENTS=40;
const MAX_RAW_BYTES=4*1024*1024;
const object=x=>x!==null&&typeof x==="object"&&!Array.isArray(x);
const iso=x=>typeof x==="string" && UTC.test(x) &&
  Number.isFinite(Date.parse(x)) &&
  new Date(Date.parse(x)).toISOString()===x;
const safeId=x=> (typeof x==="string"||typeof x==="number") &&
  ID.test(String(x)) ? String(x) : null;
const safeName=x=>typeof x==="string" &&
  x.length>=2&&x.length<=100&&x===x.trim()&&
  x.normalize("NFC")===x&&
  !/[\p{C}<>]/u.test(x)&&
  Buffer.byteLength(x,"utf8")<=160 ? x : null;
function sanitizeOfflineEspnScoreboard(raw) {
  try {
    if(!object(raw)||!Array.isArray(raw.events)||
       raw.events.length<1||raw.events.length>MAX_EVENTS ||
       Buffer.byteLength(JSON.stringify(raw),"utf8")>MAX_RAW_BYTES)
      return null;
    const seen=new Set(),out=[];
    for(const e of raw.events) {
      const eventId=safeId(e?.id);
      const date=e?.date;
      const status=e?.status?.type;
      const state=status?.state;
      if(state==="pre"&&((status.name!==undefined&&status.name!=="STATUS_SCHEDULED")||
         (status.completed!==undefined&&status.completed!==false)))return null;
      const season=e?.season?.type;
      if(!eventId||seen.has(eventId)||!iso(date)||
         !["pre","in","post"].includes(state)||
         !Number.isInteger(season)||season<1||season>4||
         !Array.isArray(e?.competitions)||
         e.competitions.length!==1) return null;
      seen.add(eventId);
      const members=e.competitions[0]?.competitors;
      if(!Array.isArray(members)||members.length!==2)return null;
      const normalized=[];
      for(const c of members) {
        if(!["home","away"].includes(c?.homeAway))return null;
        const id=safeId(c?.team?.id);
        const displayName=safeName(c?.team?.displayName);
        if(!id||!displayName)return null;
        normalized.push(Object.freeze({
          homeAway:c.homeAway,
          team:Object.freeze({id,displayName})
        }));
      }
      if(normalized[0].homeAway===normalized[1].homeAway||
         normalized[0].team.id===normalized[1].team.id||
         normalized[0].team.displayName.toLocaleLowerCase("en")===
         normalized[1].team.displayName.toLocaleLowerCase("en"))
        return null;
      out.push(Object.freeze({
        id:eventId,date,
        season:Object.freeze({type:season}),
        status:Object.freeze({type:Object.freeze({state})}),
        competitions:Object.freeze([Object.freeze({
          competitors:Object.freeze(normalized)
        })])
      }));
    }
    return Object.freeze({events:Object.freeze(out)});
  } catch(_){return null;}
}
module.exports = {sanitizeOfflineEspnScoreboard};
