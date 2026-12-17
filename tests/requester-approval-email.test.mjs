import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const approval = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  displayId: 'SYNTHETIC-PO',
  siteId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  requesterId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  requesterName: 'Fixture Requester',
  status: 'APPROVED_PENDING_CONCUR_REQUEST',
};

test('ordinary approval hands a PO reference to the server without putting a placeholder in the email envelope', async () => {
  const traffic = [];
  const fakeClient = {
    from: () => ({ insert: async () => ({ error: null }) }),
    functions: {
      invoke: async (name, { body }) => {
        traffic.push({ name, body });
        return { data: { success: true }, error: null };
      },
    },
  };
  const fakeModule = 'data:text/javascript,export const supabase = globalThis.fixtureApprovalClient';
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('/lib/supabaseClient.ts')) {
        return { url: fakeModule, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  globalThis.fixtureApprovalClient = fakeClient;
  globalThis.window = {};
  try {
    const { SiteApprovalIntegrationService } = await import('../services/siteApprovalIntegrationService.ts');
    const fixture = new SiteApprovalIntegrationService();
    await fixture.onPOApproved(approval, { name: 'Fixture Approver' });
    const calls = traffic.filter(({ name }) => name === 'send-notification-email');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.requester_approval_po_id, approval.id, JSON.stringify({ to: calls[0].body.to }));
    assert.deepEqual(calls[0].body, { requester_approval_po_id: approval.id });
    assert.equal(approval.status, 'APPROVED_PENDING_CONCUR_REQUEST');
    fixture.clearOutbox();
    traffic.length = 0;
    await fixture.onPOApproved(approval, { name: 'Fixture Approver' }, false);
    assert.equal(traffic.some(({ name }) => name === 'send-notification-email'), false);
  } finally {
    hooks.deregister();
    delete globalThis.fixtureApprovalClient;
    delete globalThis.window;
  }
});
