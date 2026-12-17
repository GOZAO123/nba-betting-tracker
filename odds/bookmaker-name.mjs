// NBA-46: which bookmaker's prices a board uses, for labels. Boards record it from 16 Dec 2026
// (NBA-42); older boards go by date: Betano until 10 Dec, bwin.pt 13–15 Dec.

export function bookmakerOnDay(day, recorded = null) {
  if (recorded) return recorded;
  if (!day) return null;
  if (day <= '2026-12-10') return 'betano.pt';
  if (day <= '2026-12-15') return 'bwin.pt';
  return null;
}

export function bookmakerName(slug) {
  if (slug === 'betano.pt') return 'Betano';
  if (slug === 'bwin.pt') return 'bwin.pt';
  return 'the bookmaker';
}
