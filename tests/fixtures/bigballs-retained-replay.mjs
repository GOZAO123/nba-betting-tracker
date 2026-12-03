import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { readNativeReplay } from '../../tools/bigballs-native-forecast.mjs';
import { replayReceipt } from '../../tools/bigballs-backend-native.mjs';
import { digest } from '../../tools/bigballs-native-evidence.mjs';
import { buildBigBallsResearch, contract } from '../../tools/bigballs-prospective-research.mjs';

export function loadRetainedBrunson(root) {
  const json = name => JSON.parse(readFileSync(join(root, name), 'utf8'));
  const replay = readNativeReplay(join(root, 'forecast'));
  assert.equal(replay.forecast.sha256, '3737910ff3dcc0b80bca6be9dd37b21307ceae3341617d676c81c3be00fe27d9');
  assert.equal(replay.forecast.value.datasetKind, 'genuine');
  assert.equal(replay.observation.qualification, 'schedule_only');
  assert.equal(replay.results.length, 1);
  const attempts = readdirSync(root).filter(name => name.endsWith('.attempt.json'));
  assert.equal(attempts.length, 6);
  const byAcquisition = new Map();
  for (const name of attempts) {
    const stem = name.slice(0, -'.attempt.json'.length);
    const attempt = json(name);
    const meta = json(stem + '.json');
    const bytes = readFileSync(join(root, stem + '.body'));
    assert.equal(attempt.datasetKind, 'genuine');
    assert.equal(meta.requestUrl, attempt.requestUrl);
    assert.equal(meta.acquisitionRef, attempt.acquisitionRef);
    assert.equal(digest(bytes), meta.sha256);
    byAcquisition.set(meta.acquisitionRef, { meta, bytes });
  }
  assert.equal(byAcquisition.size, 6);
  assert.deepEqual(attempts.map(name => json(name).attemptNumber).filter(Number.isInteger).sort(), [2, 3, 4, 5, 6]);
  assert.equal(json('box.attempt.json').pilotBudget, 6);
  const history = json('historical-custody.json');
  assert.equal(history.length, 23);
  for (const receipt of history) {
    const original = JSON.parse(readFileSync(receipt.stem + '.json', 'utf8'));
    assert.equal(receipt.datasetKind, 'genuine');
    assert.equal(original.requestUrl, receipt.requestUrl);
    assert.equal(original.retrievedAtUtc, receipt.retrievedAtUtc);
    assert.equal(original.sha256, receipt.rawSha256);
    assert.equal(digest(readFileSync(receipt.stem + '.body')), receipt.rawSha256);
  }
  const value = replay.forecast.value;
  const freeze = json('freeze.json');
  const rebuilt = buildBigBallsResearch({ contract, subjectKey: value.target.namespaced.player.key,
    cutoffUtc: freeze.cutoffUtc, rawEvidence: freeze.rawHistory, syntheticLines: freeze.syntheticLines });
  assert.deepEqual(rebuilt.projection, value.projection);
  assert.deepEqual(rebuilt.probabilityDemonstrations, value.syntheticProbabilities);
  for (const receipt of value.receipts) {
    assert.equal(byAcquisition.get(receipt.acquisitionRef)?.meta.sha256, receipt.rawSha256);
  }
  const retained = receipt => {
    const source = byAcquisition.get(receipt.acquisitionRef);
    assert.equal(source?.meta.sha256, receipt.rawSha256);
    return replayReceipt(source.meta, source.bytes, receipt.sourceRef);
  };
  return { ...replay, lifecycle: retained(replay.observation.result.lifecycleReceipt),
    box: retained(replay.observation.result.boxReceipt) };
}
