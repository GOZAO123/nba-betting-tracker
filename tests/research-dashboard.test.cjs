"use strict";
// Frontend checks (CI: frontend-checks.yml). The ledger dashboard this file used to test was
// removed with the Research Center in NBA-33 (10 Dec 2026); what remains is the app-wide check.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {spawnSync} = require("node:child_process");

const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

test("all inline frontend JavaScript scripts parse, including ES modules", () => {
 const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
  .filter(x=>!/\bsrc\s*=/.test(x[1]));
 assert.ok(scripts.length>=4, "Expected inline scripts are present");
 for(const [i,s] of scripts.entries()){
  const module = /\btype\s*=\s*["']module["']/.test(s[1]);
  const args = ["--check", ...(module?["--input-type=module"]:[])];
  const result = spawnSync(process.execPath,args,{input:s[2],encoding:"utf8"});
  assert.equal(result.status,0,"Script "+(i+1)+" failed: "+result.stderr);
 }
});

test("the app loads only the Firebase modules the Board needs and calls no backend functions", () => {
 const imports = [...html.matchAll(/from 'https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\/([a-z-]+)\.js'/g)].map(m=>m[1]);
 assert.deepEqual(imports, ["firebase-app","firebase-auth","firebase-firestore"]);
 assert.doesNotMatch(html, /httpsCallable|getFunctions|runTransaction|onSnapshot|updateDoc|deleteDoc/);
 // The one browser write (owner, 20 Dec 2026): the push-notification token, and nothing else.
 const writes = [...html.matchAll(/setDoc\((doc\([^)]*\))/g)].map(m => m[1]);
 assert.deepEqual(writes, ["doc(db,'users',u.uid,'pushTokens',id)"]);
});

test("the Board stays read-only and renders data as text, never HTML", () => {
 const board = html.slice(html.indexOf("// NBA-22: Today's Board"), html.indexOf("navigator.serviceWorker.register"));
 assert.ok(board.length > 1000, "Board block found");
 assert.match(board, /getDocFromServer/);
 assert.doesNotMatch(board, /innerHTML|insertAdjacentHTML|outerHTML/);
});
