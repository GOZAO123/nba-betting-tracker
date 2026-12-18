"use strict";
// Owner, 18 Dec 2026: the daily limit went from 6 to 8 to make room for one hockey request.
// Hockey may only use what is left after keeping NBA_DAILY_NEED requests free for the NBA
// snapshots (4 on a Betano day, 5 on a bwin.pt day), so hockey can never starve the NBA.
const ODDSPAPI_REQUESTS_PER_UTC_DAY = 8;
const NBA_DAILY_NEED = 5;
const HOCKEY_MAX_PER_DAY = 3;

/** Pure rule, tested: may `source` reserve `amount` more today? */
function budgetAllows(record, source, amount) {
  const reserved = record.reserved ?? 0, hockey = record.hockey ?? 0;
  if (reserved + amount > ODDSPAPI_REQUESTS_PER_UTC_DAY) return false;
  if (source !== "hockey") return true;
  const nbaUsed = Math.max(0, reserved - hockey);
  const keepForNba = Math.max(0, NBA_DAILY_NEED - nbaUsed);
  return hockey + amount <= HOCKEY_MAX_PER_DAY && reserved + amount + keepForNba <= ODDSPAPI_REQUESTS_PER_UTC_DAY;
}

module.exports = { ODDSPAPI_REQUESTS_PER_UTC_DAY, NBA_DAILY_NEED, HOCKEY_MAX_PER_DAY, budgetAllows };
