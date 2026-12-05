"use strict";

// Count SDK operations in an emulator rehearsal. Index scan billing and RPC
// retries below this SDK boundary are deliberately outside these observations.
function measureFirestore(db) {
  const count = { documentReads: 0, queryReads: 0, queryCalls: 0, transactions: 0,
    transactionRetries: 0, transactionReads: 0, committedWrites: 0, transactionWriteAttempts: 0 };
  const measure = (result, transaction = false) => {
    const query = typeof result?.size === "number";
    const reads = query ? Math.max(result.size, 1) : Array.isArray(result) ? result.length : 1;
    count.documentReads += reads;
    if (query) { count.queryCalls++; count.queryReads += reads; }
    if (transaction) count.transactionReads += reads;
    return result;
  };
  const ref = target => new Proxy(target, {
    get(object, property) {
      const value = Reflect.get(object, property, object);
      if (typeof value !== "function") return value;
      if (property === "get") return async (...args) => measure(await value.apply(object, args));
      if (["doc", "collection", "where", "orderBy", "limit"].includes(property)) {
        return (...args) => ref(value.apply(object, args));
      }
      return value.bind(object);
    }
  });
  const instrumented = new Proxy(db, {
    get(object, property) {
      const value = Reflect.get(object, property, object);
      if (typeof value !== "function") return value;
      if (["collection", "doc"].includes(property)) return (...args) => ref(value.apply(object, args));
      if (property === "getAll") return async (...args) => measure(await value.apply(object, args));
      if (property !== "runTransaction") return value.bind(object);
      return async (callback, ...options) => {
        count.transactions++;
        let calls = 0;
        let writes = 0;
        const result = await value.call(object, real => {
          if (calls++) count.transactionRetries++;
          writes = 0;
          const tx = new Proxy(real, {
            get(transaction, method) {
              const action = Reflect.get(transaction, method, transaction);
              if (method === "get" || method === "getAll") {
                return async (...args) => measure(await action.apply(transaction, args), true);
              }
              if (["set", "create", "update", "delete"].includes(method)) {
                return (...args) => {
                  count.transactionWriteAttempts++;
                  writes++;
                  return action.apply(transaction, args);
                };
              }
              return typeof action === "function" ? action.bind(transaction) : action;
            }
          });
          return callback(tx);
        }, ...options);
        count.committedWrites += writes;
        return result;
      };
    }
  });
  return { db: instrumented, counts: () => ({ ...count }) };
}

module.exports = { measureFirestore };
