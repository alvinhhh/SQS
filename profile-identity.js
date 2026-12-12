const indexes = new WeakMap();
const hex = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
const encoder = new TextEncoder();

export async function profileKey(memberId) {
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode('sqs-profile:' + memberId));
  let key = '';
  for (const byte of new Uint8Array(hash)) key += hex[byte];
  return key;
}

// A directory page only needs the visible keys. A reverse lookup from a
// profile URL can fill in the remainder. Share work across overlapping reads.
export function profileIndex(doc, ids = null) {
  let state = indexes.get(doc);
  if (!state) {
    state = {
      allowed: new Set(doc.students.map(member => member.id)), pending: new Map(),
      value: { byMember: new Map(), byKey: new Map() },
    };
    indexes.set(doc, state);
  }
  if (state.all) return state.all;
  const waiting = [];
  for (const id of ids || state.allowed) {
    if (state.value.byMember.has(id) || !state.allowed.has(id)) continue;
    let task = state.pending.get(id);
    if (!task) {
      task = profileKey(id).then(key => {
        state.value.byMember.set(id, key);
        state.value.byKey.set(key, id);
        state.pending.delete(id);
      }, error => {
        indexes.delete(doc);
        throw error;
      });
      state.pending.set(id, task);
    }
    waiting.push(task);
  }
  const result = waiting.length ? Promise.all(waiting).then(() => state.value) : Promise.resolve(state.value);
  if (!ids) state.all = result;
  return result;
}
