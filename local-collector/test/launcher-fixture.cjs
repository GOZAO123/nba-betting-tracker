'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const {sha} = require('../format.cjs');
const {qualifySynthetic} = require('../trusted-launcher.cjs');

function signedFixture({root,manifestBytes,launcher,installation,now,architecture,owner}) {
  const {privateKey,publicKey} = crypto.generateKeyPairSync('ed25519');
  const rootBytes = publicKey.export({type:'spki',format:'pem'});
  const payload = {version:1,namespace:'SYNTHETIC',id:crypto.randomUUID(),measurement:sha(manifestBytes),
    launcher:sha(fs.readFileSync(launcher)),installation,policy:'PERSISTENT_CREDENTIAL_ISOLATION_V1',
    purposes:['BOOTSTRAP','OBSERVATION'],issuedAt:now(),expiresAt:now()+120000,
    review:'synthetic-independent-review',architecture,owner};
  const sign = value => {
    const bytes = Buffer.from(JSON.stringify(value));
    return {bytes,signature:crypto.sign(null,bytes,privateKey)};
  };
  let active = sign(payload);
  const config = {root,manifestBytes,launcher,rootBytes,executable:process.execPath,now,readActive:()=>{
    if (!active) throw Object.assign(Error('RELEASE_GRANT_REVOKED'),{code:'RELEASE_GRANT_REVOKED'});
    return active;
  }};
  return {payload,config,qualify:()=>qualifySynthetic(config),replace:value=>{active=sign(value);},
    revoke:()=>{active=null;},restore:()=>{active=sign(payload);},receipt:()=>({reviewer:rootBytes,bytes:active.bytes.toString('base64'),
      signature:active.signature.toString('base64')})};
}
module.exports = {signedFixture};
