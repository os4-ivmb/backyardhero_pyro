import test from 'node:test';
import assert from 'node:assert/strict';
import { rememberDraft, recoverDraft, forgetDraft } from '../src/util/localDraft.mjs';

test('local drafts exclude codes and survive completion of an older save', () => {
  const storage = new Map();
  globalThis.sessionStorage = {
    getItem: key => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  globalThis.window = { confirm: () => true };
  const show = { id: 4, created_at: 'today', authorization_code: 'server' };
  const edit = name => JSON.stringify({ name, items: [], authorization_code: 'private' });
  const older = rememberDraft(show, edit('first'));
  rememberDraft(show, edit('latest'));
  forgetDraft(older);
  assert.equal(storage.size, 1);
  assert.ok(![...storage.values()][0].includes('private'));
  assert.equal(recoverDraft(show).name, 'latest');
  assert.equal(recoverDraft(show).authorization_code, 'server');
  assert.equal(recoverDraft({ ...show, created_at: 'yesterday' }), undefined);
  assert.equal(rememberDraft({ ...show, id: 'cloud-id' }, edit('cloud')), undefined);
  let asked;
  window.confirm = message => { asked = message; return true; };
  rememberDraft({ ...show, version: '3.0' }, edit('old'));
  recoverDraft({ ...show, version: '4' });
  assert.doesNotMatch(asked, /changed after/);
  recoverDraft({ ...show, version: '5' }); // An approved agent edit skips a version.
  assert.match(asked, /changed after these edits/);
  window.confirm = () => false;
  assert.equal(recoverDraft(show), undefined);
  assert.equal(storage.size, 0);
  delete globalThis.window;
  delete globalThis.sessionStorage;
});
