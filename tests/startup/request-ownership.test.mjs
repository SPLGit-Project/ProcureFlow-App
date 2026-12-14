import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../../utils/requestOwnership.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { getRequestOwnership } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const directory = new Map([['person-explicit', { name: 'Fixture Delegate' }]]);
const siteRoute = {
  site_id: 'site-a',
  approval_manager_id: 'person-site', approval_manager_name: 'Fixture Site Manager',
  escalation_manager_id: 'person-final', escalation_manager_name: 'Fixture Executive',
};
const pending = { status: 'PENDING_APPROVAL', requesterId: 'person-requester' };

test('current approval owner uses active routing and deduplicates parallel names', () => {
  assert.deepEqual(getRequestOwnership(pending, directory, siteRoute).labels, ['Fixture Site Manager']);
  assert.deepEqual(getRequestOwnership(pending, directory, {
    ...siteRoute, approval_manager_id: null, approval_manager_name: 'Fixture email route',
  }).labels, ['Fixture email route']);
  assert.deepEqual(getRequestOwnership({ ...pending, routingAssignedApproverId: 'person-explicit' }, directory, siteRoute).labels,
    ['Fixture Site Manager', 'Fixture Delegate']);
  assert.deepEqual(getRequestOwnership({ ...pending, routingAssignedApproverId: 'person-site' }, directory, siteRoute).labels,
    ['Fixture Site Manager']);
  assert.deepEqual(getRequestOwnership({ ...pending, requesterId: 'person-site' }, directory, siteRoute).labels,
    ['Unassigned']);
});

test('a staged handoff is authoritative and a legacy escalation uses the designated executive', () => {
  assert.deepEqual(getRequestOwnership({
    ...pending, approvalEscalationStage: 'INTERMEDIATE', routingAssignedApproverId: 'person-explicit',
  }, directory, siteRoute).labels, ['Fixture Delegate']);
  assert.deepEqual(getRequestOwnership({
    ...pending, approvalEscalationStage: 'INTERMEDIATE', routingAssignedApproverId: 'person-explicit',
    approvalEscalationAssigneeName: 'Fixture Delegate',
  }, new Map(), undefined).labels, ['Fixture Delegate']);
  assert.deepEqual(getRequestOwnership({
    ...pending, status: 'ESCALATED', routingAssignedApproverId: 'person-explicit',
  }, directory, siteRoute).labels, ['Fixture Executive']);
  assert.deepEqual(getRequestOwnership({
    ...pending, status: 'ESCALATED', approvalEscalationStage: 'FINAL', routingAssignedApproverId: 'person-final',
  }, directory, siteRoute).labels, ['Fixture Executive']);
});

test('missing route, failed read, operational queue and closed work are distinct', () => {
  assert.deepEqual(getRequestOwnership(pending, directory, null).labels, ['Unassigned']);
  assert.deepEqual(getRequestOwnership(pending, directory, undefined).labels, ['Assignment unavailable']);
  assert.deepEqual(getRequestOwnership({ ...pending, status: 'APPROVED_PENDING_CONCUR' }, directory, siteRoute).labels,
    ['Concur PO entry']);
  assert.deepEqual(getRequestOwnership({ ...pending, status: 'CLOSED', routingAssignedApproverId: 'person-explicit' }, directory, siteRoute).labels,
    ['No action']);
});
