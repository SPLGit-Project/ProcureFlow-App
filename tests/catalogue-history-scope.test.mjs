import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogueHistoryScope, scopedCatalogueHistory} from '../utils/catalogueHistoryScope.ts';

test('history is usable only for the same user, session and selected sites', () => {
  const key = catalogueHistoryScope('user-a','session-a',['site-b','site-a']);
  const state = {key,status:'ready',dates:{item:'2026-12-01'}};
  assert.equal(scopedCatalogueHistory(state,catalogueHistoryScope('user-a','session-a',['site-a','site-b'])),state);
  for (const changed of [
    catalogueHistoryScope('user-b','session-a',['site-a','site-b']),
    catalogueHistoryScope('user-a','session-b',['site-a','site-b']),
    catalogueHistoryScope('user-a','session-a',['site-a']),
  ]) assert.deepEqual(scopedCatalogueHistory(state,changed),{key:changed,status:'loading',dates:{}});
});
test('an old late response cannot mask a newer scope error', () => {
  const key = catalogueHistoryScope('u','s',['new']);
  const old = {key:catalogueHistoryScope('u','s',['old']),status:'ready',dates:{item:'2026-01-01'}};
  assert.equal(scopedCatalogueHistory(old,key).status,'loading');
  const error = {key,status:'error',dates:{}};
  assert.equal(scopedCatalogueHistory(error,key).status,'error');
});
