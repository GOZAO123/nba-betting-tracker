'use strict';

// Shared read-only gate for issuance and claim. Consistency of these records
// does not establish genuine source origin or global mapping completeness.
const {makeTransactionJournalReader}=require('./transaction-journal-reader.cjs');
const {makeTransactionSourceReader}=require('./transaction-source-reader.cjs');
const {readRegistry}=require('./transaction-registry-reader.cjs');
const {recoveryMatchesMapping}=require('./recovery-fence.cjs');
const MINUTE=60000;

const isReviewFixtureId=id=>typeof id==='string'&&/^[A-Za-z0-9._:-]{1,120}$/.test(id)&&id!=='.'&&id!=='..';

function checkedReviewDb(db) {
 if(typeof db?.doc!=='function'||typeof db?.runTransaction!=='function')
  throw new TypeError('Trusted review database required');
 return {
  doc(path){
   const ref=db.doc(path);
   if(ref?.path!==path)throw Error('Reference mismatch');
   return ref;
  },
  collection(path){
   const ref=db.collection(path);
   if(ref?.path!==path)throw Error('Reference mismatch');
   return ref;
  },
  runTransaction(work,options){return db.runTransaction(work,options);}
 };
}

function makeVerifiedReviewLoader({db,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence}) {
 const journal=makeTransactionJournalReader({db,makeOfflineFixtureReviewJournal});
 const source=makeTransactionSourceReader({db,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody});
 return async function loadVerifiedReview(tx,fixtureId,now){
  if(!isReviewFixtureId(fixtureId))return null;
  const review=await journal(tx,fixtureId);
  if(review?.status!=='APPROVED_JOURNAL_ONLY'||review.fixtureId!==fixtureId)return null;
  const tick=now();
  const custody=await source({
   tx,fixtureId,packetDigest:review.sourcePacketDigest,pairs:review.pairs,now:tick
  });
  if(custody?.status!=='SOURCE_CONSISTENCY_ONLY'||
     (recoveryFence!==undefined&&!recoveryMatchesMapping(recoveryFence,custody.packet.selection)))return null;
  const {provider,espn}=custody.packet;
  const startTime=Date.parse(provider.startTime);
  const reviewedAt=Date.parse(review.reviewedAt);
  const providerAt=Date.parse(provider.capturedAt);
  const espnAt=Date.parse(espn.capturedAt);
  if(![tick,startTime,reviewedAt,providerAt,espnAt].every(Number.isSafeInteger)||
     reviewedAt<Math.max(providerAt,espnAt)||reviewedAt>tick||
     reviewedAt>=startTime-5*MINUTE||reviewedAt-providerAt>30*MINUTE||
     reviewedAt-espnAt>30*MINUTE)return null;
  const registry=await readRegistry({db,tx,fixtureId,pairs:review.pairs});
  if(registry?.status!=='REGISTRY_CONSISTENCY_ONLY'||registry.fixtureId!==fixtureId)return null;
  const validUntilMs=Math.min(
   startTime-5*MINUTE,reviewedAt+48*60*MINUTE,providerAt+30*MINUTE,espnAt+30*MINUTE,
   custody.packet.selection?.inventoryExpiresAtMs??Infinity
  );
  const finishedAt=now();
  if(!Number.isSafeInteger(finishedAt)||finishedAt<tick||finishedAt>=validUntilMs)return null;
  return Object.freeze({
   fixtureId,reviewRevision:review.reviewRevision,reviewEventDigest:review.reviewEventDigest,
   sourcePacketDigest:review.sourcePacketDigest,participant1Id:provider.participants[0].participantId,
   participant2Id:provider.participants[1].participantId,startTime,validUntilMs
  });
 };
}

module.exports={checkedReviewDb,isReviewFixtureId,makeVerifiedReviewLoader};
