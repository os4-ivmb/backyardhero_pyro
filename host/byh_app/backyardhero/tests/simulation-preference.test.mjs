import test from 'node:test';
import assert from 'node:assert/strict';

test('3D previews start on, upgrade once and remember later browser choices', async t => {
  const storage = new Map();
  globalThis.window = { localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } };
  t.after(() => { delete globalThis.window; });

  // Recreate the store on each page load, keeping the same browser storage.
  let page = 0;
  const load = async () => (await import(`../src/store/useAppStore.js?page=${++page}`)).default.getState();
  assert.equal((await load()).simulationDefault, true);

  storage.set('byh-app-store', JSON.stringify({
    version: 0, state: { stagedShowId: 42, simulationDefault: false },
  }));
  const upgraded = await load();
  assert.equal(upgraded.simulationDefault, true);
  assert.equal(upgraded.stagedShowId, 42);

  upgraded.setSimulationDefault(false);
  const disabled = await load();
  assert.equal(disabled.simulationDefault, false);
  assert.equal(disabled.stagedShowId, 42);
  disabled.setSimulationDefault(true);
  assert.equal((await load()).simulationDefault, true);
});
