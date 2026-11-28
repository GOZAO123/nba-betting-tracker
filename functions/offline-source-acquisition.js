"use strict";

// Disconnected, manual backend composition. Only the closed-over handoffs
// can establish capture provenance here; Firestore rows alone cannot.
const {makeOfflineManualFixturesCollector}=require("./offline-manual-fixtures-collector");
const {makeOfflineFixedEspnScoreboardAcquisition}=require("./offline-fixed-espn-scoreboard-acquisition");
const {sanitizeOfflineEspnScoreboard,digestOfflineEspnScoreboard}=require("./offline-espn-scoreboard-custody");
const {makeOfflineTwoSourceBindingCustody}=require("./offline-two-source-binding-custody");
const {makeOfflineFixtureEspnReviewPacket}=require("./offline-fixture-espn-review-packet");
const {makeOfflineSourceBoundGloballyGuardedReviewJournal}=require("./offline-fixtures-atomic-source-review-journal");
const {makeOfflineFixturesTeamReviewGate}=require("./offline-fixtures-team-review-gate");
const {makeOfflineSharedBudgetReservation}=require("./offline-identity-quota-firestore-reserve");

const {hasTrustedMappingAuthority}=require("./offline-trusted-mapping-inventory");
const {loadSelectedEvidence}=require("./offline-selected-event-evidence");
const {custodyScope}=require("./offline-quote-authorization/durable-custody.cjs");
const {recoveryIsCurrent,recoveryGeneration}=require("./offline-quote-authorization/recovery-fence.cjs");
const {makeProtectedQuotaAttempt,hasOfflineQuotaAuthority}=require("./offline-protected-quota");

const PROVIDER_SOURCE="ODDSPAPI_V4_FIXTURES";
const ESPN_SOURCE="ESPN_NBA_SCOREBOARD";
const PROVIDER_ROOT="_internal/teamEvidence/fixtureTeamSnapshots/";
const ESPN_ROOT="_internal/teamReview/espnSnapshots/";
const DENIED=Object.freeze({status:"DENIED"});
const UNAVAILABLE=Object.freeze({status:"SOURCE_UNAVAILABLE"});
const DIGEST=/^[a-f0-9]{64}$/;
const exact=(row,keys)=>row!==null&&typeof row==="object"&&
  Object.getPrototypeOf(row)===Object.prototype&&Reflect.ownKeys(row).length===keys.length&&
  keys.every(k=>Object.hasOwn(Object.getOwnPropertyDescriptor(row,k)??{},"value"));

function makeOfflineSourceAcquisition(config={}) {
  if(config.enabled!==true)return Object.freeze({
    discoverProvider:async()=>DENIED,captureEspn:async()=>DENIED,
    loadPrivatePacket:async()=>null,bindSources:async()=>DENIED,reviewSources:async()=>DENIED
  });
  const {db,ownerUid,discoveryApprovalId,fixtureId,fixtureStartMs,now=Date.now,
    getApiKey,providerFetch,espnFetch,readApprovedBinding,readApprovedReview,mappingAuthority,durableCustody,signSource,recoveryFence,
    quotaAuthority,requireProtectedQuota=false}=config;
  const selected=mappingAuthority!==undefined;
  if(selected&&!hasTrustedMappingAuthority(mappingAuthority))
    throw new TypeError("Trusted mapping approval required.");
  if((durableCustody!==undefined&&(!selected||custodyScope(durableCustody)===null||typeof signSource!=="function"))||
     (durableCustody===undefined&&signSource!==undefined))
    throw new TypeError("Trusted durable source signer and mapping required.");
  if(typeof ownerUid!=="string"||!ownerUid||typeof fixtureId!=="string"||
     !/^[A-Za-z0-9._:-]{1,120}$/.test(fixtureId)||[".",".."].includes(fixtureId)||
     !Number.isSafeInteger(fixtureStartMs)||fixtureStartMs<0||
     [now,getApiKey,providerFetch,espnFetch,readApprovedBinding,readApprovedReview]
       .some(fn=>typeof fn!=="function"))
    throw new TypeError("Trusted source acquisition configuration required.");
  const startTime=new Date(fixtureStartMs).toISOString();
  const protectedMode=requireProtectedQuota||recoveryGeneration(recoveryFence)?.requireProtectedQuota===true||quotaAuthority!==undefined;
  const quotaConfigured=typeof requireProtectedQuota==="boolean"&&
    (!protectedMode||hasOfflineQuotaAuthority(quotaAuthority));
  const protectedAttempt=protectedMode&&quotaConfigured?makeProtectedQuotaAttempt({
    quotaAuthority,attemptId:"discovery:"+discoveryApprovalId,getFirestore:()=>db,now
  }):null;
  const reserve=makeOfflineSharedBudgetReservation({getFirestore:()=>db,now});
  async function checkGeneration(){
    if(recoveryFence!==undefined&&!await recoveryIsCurrent(recoveryFence))
      throw Error("Discovery generation fenced");
  }
  async function requireProviderDispatch(){
    await checkGeneration();
    if(protectedAttempt)await protectedAttempt.checkDispatch();
  }
  const checkProvider=protectedMode||recoveryFence!==undefined;
  const journal=makeOfflineSourceBoundGloballyGuardedReviewJournal({db,mappingAuthority,durableCustody,now});
  let providerPin,espnPin,boundPacket,espnAttempted=false;

  function verified(request){
    try{
      return request?.auth?.uid===ownerUid&&request.auth.token?.email_verified===true&&exact(request.data,[]);
    }catch(_){return false;}
  }

  function pin(receipt,digest,source){
    const pattern=source===PROVIDER_SOURCE? /^ODDSPAPI_FIXTURES_[A-F0-9]{32}$/ : /^ESPN_CAPTURE_[A-F0-9]{32}$/;
    if(!exact(receipt,["source","reference","capturedAt"])||receipt.source!==source||
       typeof receipt.reference!=="string"||!pattern.test(receipt.reference)||
       typeof receipt.capturedAt!=="string"||!Number.isFinite(Date.parse(receipt.capturedAt))||
       typeof digest!=="string"||!DIGEST.test(digest))return null;
    return Object.freeze({...receipt,digest});
  }

  const discover=makeOfflineManualFixturesCollector({
    enabled:true,ownerUid,approvalId:discoveryApprovalId,getDb:()=>db,now,
    reserve:checkProvider?async(...args)=>{
      if(!quotaConfigured)throw Error("Protected discovery quota unavailable");
      await checkGeneration();
      return (protectedAttempt?.reserve??reserve)(...args);
    }:reserve,
    getApiKey:checkProvider?async()=>{await requireProviderDispatch();return getApiKey();}:getApiKey,
    fetchImpl:checkProvider?async(url,options)=>{
      await requireProviderDispatch();
      if(options.signal?.aborted)throw Error("Discovery window closed");
      return providerFetch(url,options);
    }:providerFetch,
    deliverPrivateReceipt(receipt,digest){
      if(providerPin)return false;
      providerPin=pin(receipt,digest,PROVIDER_SOURCE);
      return !!providerPin;
    }
  });
  const espn=makeOfflineFixedEspnScoreboardAcquisition({
    db,now,fetchImpl:espnFetch,allowAmbiguousScoreboard:selected,
    deliverPrivateReceipt(receipt,digest){
      if(espnPin)return false;
      espnPin=pin(receipt,digest,ESPN_SOURCE);
      return !!espnPin;
    }
  });

  async function lookup(path){
    const ref=db.doc(path);
    if(ref?.path!==path)throw Error("Private source path mismatch");
    const snapshot=await ref.get();
    return snapshot?.exists===true?snapshot.data():null;
  }

  async function boundEvidence(){
    if(!providerPin||!espnPin)return null;
    const [p,e]=await Promise.all([
      lookup(PROVIDER_ROOT+providerPin.reference),lookup(ESPN_ROOT+espnPin.reference)
    ]);
    if(!p||!e||p.source!==providerPin.source||p.reference!==providerPin.reference||
       p.capturedAt!==providerPin.capturedAt||p.digest!==providerPin.digest||
       e.source!==espnPin.source||e.reference!==espnPin.reference||e.capturedAt!==espnPin.capturedAt)
      return null;
    const scoreboard=sanitizeOfflineEspnScoreboard(e.scoreboard);
    if(!scoreboard||digestOfflineEspnScoreboard(e.reference,e.capturedAt,scoreboard)!==espnPin.digest)
      return null;
    const {receivedAt,...providerReceipt}=p;
    return {providerReceipt,espnScoreboard:scoreboard,
      espnMetadata:{reference:e.reference,capturedAt:e.capturedAt}};
  }

  function buildPacket(input){
    if(!selected)return makeOfflineFixtureEspnReviewPacket(input);
    return db.runTransaction(tx=>loadSelectedEvidence({db,tx,authority:mappingAuthority,input,durableCustody}));
  }

  async function loadPacket(){
    const evidence=await boundEvidence();
    if(!evidence)return null;
    const packet=await buildPacket({fixtureId,...evidence,now:now()});
    return packet?.provider.startTime===startTime?packet:null;
  }

  async function bindSources(request){
    if(!verified(request))return DENIED;
    try{
      const approval=await readApprovedBinding();
      if(!exact(approval,["fixtureId","providerReference","espnReference","packetDigest"]))return DENIED;
      const {fixtureId:approvedFixture,providerReference,espnReference,packetDigest}=approval;
      if(approvedFixture!==fixtureId||providerReference!==providerPin?.reference||
         espnReference!==espnPin?.reference||typeof packetDigest!=="string"||!DIGEST.test(packetDigest))return DENIED;
      const packet=await loadPacket();
      if(packet?.packetDigest!==packetDigest)return UNAVAILABLE;
      const token=Object.freeze({});
      const binder=makeOfflineTwoSourceBindingCustody({
        db,now,mappingAuthority,durableCustody,signSource,
        authorizeBinding:(candidate,proposal)=>candidate===token&&
          proposal.fixtureId===fixtureId&&proposal.providerReference===providerReference&&
          proposal.espnReference===espnReference,
        // Retry-safe. The binder computes all these values from the two
        // documents read in its transaction, not from the preview.
        attestSourceOrigins:(candidate,proof,sources)=>candidate===token&&
          proof.fixtureId===fixtureId&&proof.providerReference===providerPin.reference&&
          proof.providerDigest===providerPin.digest&&sources.providerCapturedAt===providerPin.capturedAt&&
          proof.espnReference===espnPin.reference&&proof.espnDigest===packet.espn.digest&&
          sources.espnCapturedAt===espnPin.capturedAt&&sources.espnScoreboardDigest===espnPin.digest&&
          proof.packetDigest===packetDigest
      });
      const result=await binder.bindSources({fixtureId,providerReference,espnReference},token);
      if(result.status==="STORED")boundPacket=packetDigest;
      return result;
    }catch(_){return UNAVAILABLE;}
  }

  async function reviewSources(request){
    if(!verified(request)||!boundPacket)return DENIED;
    try{
      const decision=await readApprovedReview();
      if(!exact(decision,["packetDigest","action","expectedRevision","reviewerReference","pairs"])||
         decision.packetDigest!==boundPacket)return DENIED;
      const pinned=structuredClone(decision);
      const token=Object.freeze({});
      const gate=makeOfflineFixturesTeamReviewGate({
        now,
        ...(selected?{buildPacket}:{}),
        authorize:candidate=>candidate===token?
          {allowed:true,reviewerReference:pinned.reviewerReference}:null,
        loadEvidence:async selectedFixture=>{
          if(selectedFixture!==fixtureId)return null;
          const evidence=await boundEvidence();
          if(selected)return evidence;
          const packet=evidence&&makeOfflineFixtureEspnReviewPacket({fixtureId,...evidence,now:now()});
          return packet?.packetDigest===pinned.packetDigest?evidence:null;
        },
        loadHistory:journal.loadHistory,
        appendDecision:input=>input.packetDigest===pinned.packetDigest&&journal.appendDecision(input)
      });
      const {action,expectedRevision,pairs}=pinned;
      if(action!=="APPROVE"&&pairs!==null)return DENIED;
      return Object.freeze(await gate.submit(token,{
        fixtureId,action,expectedRevision,...(action==="APPROVE"?{pairs}:{})
      }));
    }catch(_){return UNAVAILABLE;}
  }

  return Object.freeze({
    async discoverProvider(request){
      if(!verified(request)||!quotaConfigured)return DENIED;
      try {return await discover(request);}catch(_){return UNAVAILABLE;}
    },
    async captureEspn(request){
      if(!verified(request)||espnAttempted)return DENIED;
      espnAttempted=true;
      return espn.captureForFixtureStart(fixtureStartMs);
    },
    // Private operator read, never connected to a browser or callable.
    async loadPrivatePacket(request){
      if(!verified(request))return null;
      try{return await loadPacket();}catch(_){return null;}
    },
    bindSources,reviewSources
  });
}

module.exports={makeOfflineSourceAcquisition};
