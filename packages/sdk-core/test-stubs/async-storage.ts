/**
 * In-memory stand-in for @react-native-async-storage/async-storage.
 *
 * apps/mobile is outside this workspace and its native modules are not
 * installed here, but its pure logic (lib/accounts.ts) is worth testing from
 * sdk-core's suite — the same way the detached twins already are. Aliased in
 * vitest.config.ts.
 */
// Held on globalThis, not in module scope: tests call vi.resetModules() to
// get a clean copy of the module under test, which would otherwise hand that
// module a second, empty store while the test kept the first.
const store: Map<string, string> =
  ((globalThis as { __thanosTestStorage?: Map<string, string> }).__thanosTestStorage ??= new Map());

const AsyncStorage = {
  async getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
  async setItem(k: string, v: string) { store.set(k, v); },
  async removeItem(k: string) { store.delete(k); },
  async multiGet(keys: string[]) { return keys.map((k) => [k, store.has(k) ? store.get(k)! : null] as [string, string | null]); },
  async multiRemove(keys: string[]) { keys.forEach((k) => store.delete(k)); },
  async clear() { store.clear(); },
  /** Test helper — not part of the real API. */
  __store: store,
};

export default AsyncStorage;
