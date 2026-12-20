// Minimal Firestore REST client (NBA-26): read, write and list documents with an access token.

const ROOT = 'https://firestore.googleapis.com/v1/projects/nba-betting-tracker-3979d/databases/(default)/documents';

// Plain JSON <-> Firestore typed values.
export function encode(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { nullValue: null };
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)])) } };
}

export function decode(value) {
  if (!value || 'nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('stringValue' in value) return value.stringValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('bytesValue' in value) return value.bytesValue;
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(decode);
  if ('mapValue' in value) return Object.fromEntries(Object.entries(value.mapValue.fields ?? {}).map(([k, v]) => [k, decode(v)]));
  return null;
}

export function firestore(token, { fetchImpl = fetch } = {}) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async (url, options = {}) => {
    const response = await fetchImpl(url, { ...options, headers });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Firestore ${options.method ?? 'GET'} failed: HTTP ${response.status}.`);
    return response.json();
  };
  return {
    async get(path) {
      const doc = await call(`${ROOT}/${path}`);
      return doc ? { ...doc, data: decode({ mapValue: { fields: doc.fields ?? {} } }) } : null;
    },
    async set(path, data) {
      return call(`${ROOT}/${path}`, { method: 'PATCH', body: JSON.stringify({ fields: encode(data).mapValue.fields }) });
    },
    // Only the named fields: a field set to undefined is deleted. With `updateTime`, the write
    // fails (and changes nothing) if the document changed since it was read.
    async update(path, data, { updateTime = null } = {}) {
      const params = Object.keys(data).map(key => `updateMask.fieldPaths=${encodeURIComponent(key)}`);
      if (updateTime) params.push(`currentDocument.updateTime=${encodeURIComponent(updateTime)}`);
      const fields = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined).map(([k, v]) => [k, encode(v)]));
      return call(`${ROOT}/${path}?${params.join('&')}`, { method: 'PATCH', body: JSON.stringify({ fields }) });
    },
    // Every document of a collection, with its ID and decoded data (read-only).
    async list(path) {
      const docs = [];
      let pageToken = '';
      do {
        const page = await call(`${ROOT}/${path}?pageSize=100${pageToken ? `&pageToken=${pageToken}` : ''}`);
        for (const doc of page?.documents ?? []) {
          docs.push({ id: doc.name.split('/').at(-1), createTime: doc.createTime ?? null, updateTime: doc.updateTime ?? null,
            data: decode({ mapValue: { fields: doc.fields ?? {} } }) });
        }
        pageToken = page?.nextPageToken ?? '';
      } while (pageToken);
      return docs;
    },
    // Delete one document (used only for push tokens the browser no longer accepts).
    async remove(path) {
      return call(`${ROOT}/${path}`, { method: 'DELETE' });
    },
    // Document IDs of a collection, including "missing" parents that only hold subcollections.
    async listIds(path) {
      const ids = [];
      let pageToken = '';
      do {
        const page = await call(`${ROOT}/${path}?pageSize=100&showMissing=true&mask.fieldPaths=__name__${pageToken ? `&pageToken=${pageToken}` : ''}`);
        for (const doc of page?.documents ?? []) ids.push(doc.name.split('/').at(-1));
        pageToken = page?.nextPageToken ?? '';
      } while (pageToken);
      return ids;
    }
  };
}
