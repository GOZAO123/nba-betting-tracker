'use strict';
// Offline composition only. No provider or production wiring.
const {makeAtomicClaim}=require('./atomic-claim.cjs');
const {checkedReviewDb,makeVerifiedReviewLoader}=require('./verified-review-loader.cjs');
function makeCombinedAuthorization({enabled=false,db,ownerUid,approvalId,scope,normalizeOfflineQuoteScope,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence,now=Date.now}={}){
 if(enabled!==true)return async()=>Object.freeze({status:'DENIED'});
 if(typeof now!=='function')throw TypeError('Trusted clock required');
 const checkedDb=checkedReviewDb(db);
 const loadReview=makeVerifiedReviewLoader({db:checkedDb,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence});
 return makeAtomicClaim({enabled:true,ownerUid,approvalId,scope,normalizeOfflineQuoteScope,db:checkedDb,now,durableCustody,recoveryFence,
  async loadVerifiedReviewInTransaction(tx,fixtureId){
   return loadReview(tx,fixtureId,now);
  }});
}
module.exports={makeCombinedAuthorization};
