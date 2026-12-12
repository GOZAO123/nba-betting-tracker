// Betano line decoding lives in functions/betano-lines.js so the cloud snapshot and the PC board
// use exactly the same code. This file re-exports it for the ES-module tools.
import lines from '../functions/betano-lines.js';

export const { FAMILIES, BOOKMAKER, BOOKMAKERS, NBA_TOURNAMENT, compactCatalogue, displayName, readBetanoLines, normaliseName } = lines;
