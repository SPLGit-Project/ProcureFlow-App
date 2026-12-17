import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const poId = '11111111-1111-4111-8111-111111111111';
const siteId = '22222222-2222-4222-8222-222222222222';
const requesterId = '33333333-3333-4333-8333-333333333333';
const managerId = '44444444-4444-4444-8444-444444444444';
const alternateId = '55555555-5555-4555-8555-555555555555';
const requester = { id: requesterId, name: 'Fixture Requester', email: 'requester@example.test', role: 'SITE_USER' };
const admin = { id: alternateId, name: 'Fixture Submitting Admin', email: 'admin@example.test', role: 'ADMIN' };
const submittedPO = {
  id: poId,
  displayId: 'FIXTURE-DRAFT',
  siteId,
  requesterId,
  requesterName: requester.name,
  totalAmount: 50,
  status: 'DRAFT',
};
const savedPO = {
  display_id: 'FIXTURE-PO',
  site_id: siteId,
  requester_id: requesterId,
  status: 'PENDING_APPROVAL',
  approval_escalation_stage: null,
  assigned_approver_id: null,
};
const siteWorkflow = {
  site_name: 'Fixture Site',
  is_active: true,
  approval_manager_id: managerId,
  approval_manager_email: 'approver@example.test',
  approval_manager_name: 'Fixture Approver',
};

async function runSubmission({
  po = submittedPO,
  saved = savedPO,
  workflow = siteWorkflow,
  submitter = requester,
  poError = null,
  workflowError = null,
} = {}) {
  const reads = [];
  const writes = [];
  const invocations = [];
  const rows = {
    po_requests: { data: saved, error: poError },
    site_approval_workflows: { data: workflow, error: workflowError },
    notification_templates: { data: null },
  };
  const client = {
    from(table) {
      const conditions = {};
      const query = {
        select() { return this; },
        eq(column, value) { conditions[column] = value; return this; },
        async maybeSingle() {
          reads.push({ table, conditions });
          assert.ok(Object.hasOwn(rows, table));
          return rows[table];
        },
        async insert(row) { writes.push({ table, row }); return { error: null }; },
      };
      return query;
    },
    functions: {
      async invoke(name, { body }) {
        invocations.push({ name, body });
        return { data: { success: true }, error: null };
      },
    },
  };

  const windowBefore = globalThis.window;
  const clientBefore = globalThis.fixtureSubmissionClient;
  globalThis.window = {};
  globalThis.fixtureSubmissionClient = client;
  const fakeModule = 'data:text/javascript,export default undefined; export const supabase = globalThis.fixtureSubmissionClient';
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('/lib/supabaseClient.ts')) {
        return { url: fakeModule + '#' + crypto.randomUUID(), shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const { SiteApprovalIntegrationService } = await import(
      '../services/siteApprovalIntegrationService.ts?fixture=' + crypto.randomUUID()
    );
    const service = new SiteApprovalIntegrationService();
    service.setDispatchMode('LIVE');
    const ordinaryRoute = await service.onRequisitionCreated(po, submitter);
    return { ordinaryRoute, reads, writes, invocations, outbox: service.getOutbox() };
  } finally {
    hooks.deregister();
    if (windowBefore === undefined) delete globalThis.window;
    else globalThis.window = windowBefore;
    if (clientBefore === undefined) delete globalThis.fixtureSubmissionClient;
    else globalThis.fixtureSubmissionClient = clientBefore;
  }
}

test('draft submission routes all ordinary channels using the committed PO and active site manager', async () => {
  const result = await runSubmission();
  assert.equal(result.ordinaryRoute, true);
  assert.deepEqual(result.reads, [
    { table: 'po_requests', conditions: { id: poId } },
    { table: 'site_approval_workflows', conditions: { site_id: siteId, is_active: true } },
    { table: 'notification_templates', conditions: { template_key: 'PO_APPROVAL_REQUEST' } },
  ]);
  assert.deepEqual(result.outbox.map(row => row.channel).sort(), ['EMAIL', 'IN_APP', 'TEAMS']);
  assert.ok(result.outbox.every(row =>
    row.recipient_id === managerId && row.recipient_email === siteWorkflow.approval_manager_email
    && row.display_id === savedPO.display_id,
  ));
  assert.equal(result.writes.find(({ table }) => table === 'user_notifications').row.user_id, managerId);
  assert.equal(result.invocations.find(({ name }) => name === 'send-notification-email').body.to, siteWorkflow.approval_manager_email);
});

test('admin submission preserves the ordinary draft requester in approval messages', async () => {
  const result = await runSubmission({ submitter: admin });
  assert.equal(result.ordinaryRoute, true);
  const mail = result.invocations.find(({ name }) => name === 'send-notification-email');
  assert.equal(mail.body.to, siteWorkflow.approval_manager_email);
  assert.match(mail.body.html, /Fixture Requester/);
  assert.doesNotMatch(mail.body.html, /Fixture Submitting Admin/);
  const teams = result.outbox.find(row => row.channel === 'TEAMS');
  assert.match(JSON.stringify(teams.teams_card_payload), /Fixture Requester/);
  assert.doesNotMatch(JSON.stringify(teams.teams_card_payload), /Fixture Submitting Admin/);
});

test('ordinary submissions without a workflow or complete contact retain the generic creation event', async () => {
  for (const workflow of [null, { ...siteWorkflow, approval_manager_email: '' }]) {
    const result = await runSubmission({ workflow, submitter: admin });
    assert.equal(result.ordinaryRoute, true);
    assert.deepEqual([result.writes.length, result.invocations.length, result.outbox.length], [0, 0, 0]);
  }
});

test('committed alternate stage holds all client announcement paths for direct and draft submissions', async () => {
  for (const status of ['PENDING_APPROVAL', 'DRAFT']) {
    const result = await runSubmission({
      po: { ...submittedPO, status },
      saved: { ...savedPO, approval_escalation_stage: 'INTERMEDIATE', assigned_approver_id: alternateId },
      workflow: { ...siteWorkflow, approval_manager_id: requesterId, approval_manager_email: requester.email },
    });
    assert.equal(result.ordinaryRoute, false);
    assert.deepEqual(result.reads, [{ table: 'po_requests', conditions: { id: poId } }]);
    assert.deepEqual([result.writes.length, result.invocations.length, result.outbox.length], [0, 0, 0]);
  }
});

test('self or ambiguous assignments fail closed across client channels', async () => {
  for (const options of [
    { workflow: { ...siteWorkflow, approval_manager_id: requesterId } },
    { workflow: { ...siteWorkflow, approval_manager_email: ' REQUESTER@EXAMPLE.TEST ' } },
    { workflow: null, workflowError: { message: 'Fixture workflow lookup failure' } },
    { saved: { ...savedPO, assigned_approver_id: alternateId } },
    { saved: { ...savedPO, status: 'DRAFT' } },
    { saved: { ...savedPO, requester_id: alternateId } },
    { saved: null, poError: { message: 'Fixture lookup failure' } },
  ]) {
    const result = await runSubmission(options);
    assert.equal(result.ordinaryRoute, false);
    assert.deepEqual([result.writes.length, result.invocations.length, result.outbox.length], [0, 0, 0]);
  }
});
