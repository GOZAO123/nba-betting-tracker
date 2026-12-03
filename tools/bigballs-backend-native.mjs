import { buildNativeForecast, contract, evaluateNativeObservations, resultFromBox } from './bigballs-native-forecast.mjs';
import { buildResearchFromHistory } from './bigballs-prospective-research.mjs';
import { bigBallsIdentity, normalizeHistory, validateHistoryResponse } from './bigballs-history.mjs';
import { check, digest, fingerprint, fixture, fixturePath, origin, utc, validateArtifact } from './bigballs-native-evidence.mjs';

export { contract, evaluateNativeObservations, fingerprint };
export const keyForForecast = target => target.matchId + ':' + target.playerId;

export function readProviderEvidence(input, path, now, kind) {
  return validateArtifact(Buffer.from(input.body, 'base64'), input.meta, input.sourceRef ?? input.meta.acquisitionRef, path, now, kind);
}

export function finishNativeForecast({ target, fixtureBytes, profile, roster, player, log, list, boxes, now = Date.now, lines, datasetKind = "genuine" }) {
  const cutoff = now();
  const inputs = [fixtureBytes, profile, roster, log, list, ...boxes.values()];
  check(inputs.every(input => input.meta.datasetKind === datasetKind &&
    utc(input.meta.retrievedAtUtc, true) < cutoff), 'Evidence must precede the analysis cutoff');
  const historyResponse = input => validateHistoryResponse(Buffer.from(input.body, 'base64'), input.meta,
    input.meta.requestUrl.slice(origin.length), input.meta.acquisitionRef);
  const cutoffUtc = new Date(cutoff).toISOString();
  const data = normalizeHistory({ player, lookup: historyResponse(roster), log: historyResponse(log),
    list: historyResponse(list), readBox: matchId => historyResponse(boxes.get(matchId)),
    cutoffUtc, season: target.seasonStartingYear, exact: false });
  const historyAcquisition = inputs.map(({ meta }) => ({
    datasetKind: meta.datasetKind, acquisitionRef: meta.acquisitionRef, requestUrl: meta.requestUrl,
    rawSha256: meta.sha256, retrievedAtUtc: meta.retrievedAtUtc
  }));
  const provenance = new Set(data.dataset.sources.map(source => source.sourceRef));
  const history = data.dataset.sources.map(source => historyAcquisition.find(item => item.acquisitionRef === source.sourceRef));
  check(history.length === provenance.size && history.every(Boolean), 'Incomplete history lineage');
  return buildNativeForecast({ contract, datasetKind, target, fixture: fixtureBytes,
    membership: profile, evidencePolicy: 'evening-research:v1', cutoffUtc, syntheticLines: lines,
    historyAcquisition: history }, {
    now, read: readProviderEvidence, buildResearch: () => buildResearchFromHistory({
      ...data, subjectKey: bigBallsIdentity('player', player.id).key, cutoffUtc, lines,
      season: target.seasonStartingYear + 1
    })
  });
}

export function deriveNativeOutcome({ forecast, preservedAt, lifecycle, box, asOf }) {
  const { target, datasetKind } = forecast;
  const event = readProviderEvidence(lifecycle, fixturePath(target), asOf, datasetKind);
  const state = fixture(event, target, false, true);
  check(event.receipt.observedAt > preservedAt, 'Result lifecycle predates the freeze');
  let result = { status: state.conflicting ? 'schedule_conflict' : state.status === 'cancelled' ? 'cancelled' : 'not_finished', boxReceipt: null };
  if (!state.conflicting && state.status === 'finished') {
    check(event.receipt.observedAt >= target.scheduledStartAt, 'Finished observation precedes scheduled start');
    if (!box) result = { status: 'missing_box', boxReceipt: null };
    else {
      const evidence = readProviderEvidence(box, '/v1/nba/games/' + target.matchId + '/box', asOf, datasetKind);
      check(evidence.receipt.observedAt >= event.receipt.observedAt, 'Box observation precedes Final evidence');
      result = { ...resultFromBox(evidence, target), boxReceipt: evidence.receipt, providerBoxMetadata: evidence.payload.meta ?? null };
      if (result.status === 'played' && result.actuals['3PT'] > Math.floor(result.actuals.PTS / 3)) {
        result = { status: 'inconsistent_statistics', boxReceipt: evidence.receipt };
      }
    }
  }
  return { ...result, lifecycleStatus: state.status, lifecycleReceipt: event.receipt,
    evidenceObservedAt: result.boxReceipt?.observedAt ?? event.receipt.observedAt };
}

// These are file-independent views; only the private reader handles disk I/O.
export function replayReceipt(meta, bytes, sourceRef) {
  check(meta.datasetKind === 'genuine' && digest(bytes) === meta.sha256, 'Retained receipt hash mismatch');
  return { body: bytes.toString('base64'), meta, sourceRef };
}
