'use strict';
// Offline composition only. No provider or production wiring.
const {makeAtomicClaim}=require('./atomic-claim.cjs');
const {checkedReviewDb,makeVerifiedReviewLoader,isReviewFixtureId}=require('./verified-review-loader.cjs');
function makeFixtureBoundAuthorization({enabled=false,expectedFixtureId,db,ownerUid,approvalId,scope,normalizeOfflineQuoteScope,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence,now=Date.now,includeClaimWindow=false}={}){
 if(enabled!==true)return async()=>Object.freeze({status:'DENIED'});
 if(!isReviewFixtureId(expectedFixtureId))throw TypeError('Expected fixture required');
 if(typeof now!=='function')throw TypeError('Trusted clock required');
 const checkedDb=checkedReviewDb(db);
 const loadReview=makeVerifiedReviewLoader({db:checkedDb,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence});
 return makeAtomicClaim({enabled:true,ownerUid,approvalId,scope,normalizeOfflineQuoteScope,db:checkedDb,now,includeClaimWindow,durableCustody,recoveryFence,
  async loadVerifiedReviewInTransaction(tx,fixtureId){
   if(fixtureId!==expectedFixtureId)return null;
   return loadReview(tx,fixtureId,now);
  }});
}
module.exports={makeFixtureBoundAuthorization};
