// SYNTHETIC only. NBA-46: labels for the bookmaker whose prices a board uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bookmakerOnDay, bookmakerName } from '../odds/bookmaker-name.mjs';

test('a recorded bookmaker wins; older days go by date', () => {
  assert.equal(bookmakerOnDay('2026-12-17', 'bwin.pt'), 'bwin.pt');
  assert.equal(bookmakerOnDay('2026-12-14', 'betano.pt'), 'betano.pt');
  assert.equal(bookmakerOnDay('2026-12-08'), 'betano.pt');
  assert.equal(bookmakerOnDay('2026-12-10'), 'betano.pt');
  assert.equal(bookmakerOnDay('2026-12-13'), 'bwin.pt');
  assert.equal(bookmakerOnDay('2026-12-15'), 'bwin.pt');
  assert.equal(bookmakerOnDay('2026-12-16'), null);
  assert.equal(bookmakerOnDay(null), null);
});

test('names shown to the owner', () => {
  assert.equal(bookmakerName('betano.pt'), 'Betano');
  assert.equal(bookmakerName('bwin.pt'), 'bwin.pt');
  assert.equal(bookmakerName(null), 'the bookmaker');
});
