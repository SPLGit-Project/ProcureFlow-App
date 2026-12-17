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

const actorId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const actorAuth = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const requesterAuth = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const requesterAddress = 'fixture.requester@example.test';
const requestedEmail = { requester_approval_po_id: approval.id };

async function runEdgeFixture(options = {}) {
  const outbox = new Map();
  const graphRequests = [];
  const now = new Date();
  const approvedAt = new Date(now.getTime() - (options.stale ? 60 * 60_000 : 1000)).toISOString();
  const originalPO = {
    id: approval.id, display_id: approval.displayId, site_id: approval.siteId,
    requester_id: options.missingRequester ? null : approval.requesterId,
    assigned_approver_id: actorId, status: approval.status, approved_at: approvedAt,
  };
  const fixtureActor = { id: actorId, name: 'Fixture <Approver>', email: 'fixture.approver@example.test' };
  const fixtureRequester = {
    id: approval.requesterId, name: 'Fixture Requester', status: 'APPROVED',
    auth_user_id: requesterAuth, email: options.requesterEmail ?? requesterAddress,
  };
  const records = {
    po_requests: originalPO,
    site_approval_workflows: { approval_manager_id: actorId },
    po_approvals: { approver_id: options.unrelatedDecision ? approval.requesterId : actorId, date: now.toISOString().slice(0, 10) },
  };
  const fakeClient = {
    auth: {
      getUser: async token => ({
        data: { user: token === 'fixture-session' ? { id: actorAuth } : null },
      }),
      admin: {
        getUserById: async id => {
          assert.equal(id, requesterAuth);
          return { data: { user: { email: options.authEmail ?? requesterAddress, email_confirmed_at: now.toISOString() } } };
        },
      },
    },
    from(table) {
      const filters = {};
      const query = {
        select: () => query,
        eq(key, value) { filters[key] = value; return query; },
        like() { return query; },
        order: () => query,
        limit: () => query,
        then(resolve, reject) {
          assert.equal(table, 'site_workflow_notification_outbox');
          return Promise.resolve({
            data: options.legacyAttempt ? [{ id: 'historical-attempt' }] : [],
          }).then(resolve, reject);
        },
        async maybeSingle() {
          if (table === 'users') {
            if ('auth_user_id' in filters) {
              assert.equal(filters.auth_user_id, actorAuth);
              assert.equal(filters.status, 'APPROVED');
              return { data: fixtureActor };
            }
            assert.equal(filters.id, approval.requesterId);
            if (options.profileReadError) return { data: null, error: { message: 'Fixture error' } };
            return { data: fixtureRequester };
          }
          assert(Object.hasOwn(records, table));
          if (table === 'po_requests') assert.equal(filters.id, approval.id);
          if (table === 'site_approval_workflows') {
            assert.equal(filters.site_id, approval.siteId);
            assert.equal(filters.is_active, true);
          }
          if (table === 'po_approvals') {
            assert.equal(filters.po_request_id, approval.id);
            assert.equal(filters.action, 'APPROVED');
          }
          return { data: records[table] };
        },
        insert(row) {
          assert.equal(table, 'site_workflow_notification_outbox');
          return { select: () => ({ single: async () => {
            if (outbox.has(row.idempotency_key)) return { error: { code: '23505' } };
            const record = { ...row, id: 'claimed-email' };
            outbox.set(row.idempotency_key, record);
            return { data: { id: record.id } };
          } }) };
        },
        update(fields) {
          assert.equal(table, 'site_workflow_notification_outbox');
          return { eq: async (key, id) => {
            assert.equal(key, 'id');
            const record = [...outbox.values()].find(row => row.id === id);
            assert(record);
            Object.assign(record, fields);
            return { error: null };
          } };
        },
      };
      return query;
    },
  };

  let handle;
  const fetchBefore = globalThis.fetch;
  const clientBefore = globalThis.fixtureApprovalClient;
  const denoBefore = globalThis.Deno;
  globalThis.fixtureApprovalClient = fakeClient;
  globalThis.Deno = { serve: handler => { handle = handler; }, env: { get: () => 'fixture-config' } };
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://login.microsoftonline.com/')) {
      return Response.json({ access_token: 'fixture-token' });
    }
    assert.match(String(url), /^https:\/\/graph\.microsoft\.com\/v1\.0\/users\/.+\/sendMail$/i);
    graphRequests.push(JSON.parse(init.body));
    return new Response(null, { status: options.graphFailure ? 503 : 202 });
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('jsr:@supabase/')) {
        return {
          url: 'data:text/javascript,export const createClient = () => globalThis.fixtureApprovalClient',
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    await import(`../supabase/functions/send-notification-email/index.ts?fixture=${crypto.randomUUID()}`);
    const invoke = (body = requestedEmail, token = 'fixture-session') => handle(new Request('https://fixture.invalid', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }));
    const exercise = options.exercise ?? (call => Promise.all([call()]));
    const responses = await exercise(invoke);
    return { responses, graphRequests, records: [...outbox.values()], po: originalPO };
  } finally {
    hooks.deregister();
    globalThis.fetch = fetchBefore;
    globalThis.fixtureApprovalClient = clientBefore;
    globalThis.Deno = denoBefore;
  }
}

test('the live edge handler submits the confirmed PO requester once across simultaneous invocations and a retry', async () => {
  const { responses, graphRequests, records, po } = await runEdgeFixture({
    exercise: async invoke => {
      const first = await Promise.all([
        invoke({ ...requestedEmail, to: 'different.fixture@example.test', subject: 'Untrusted subject', html: '<p>Untrusted body</p>' }),
        invoke(),
      ]);
      return [...first, await invoke()];
    },
  });
  const results = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(results.map(result => result.status).sort(), ['ACCEPTED', 'DUPLICATE', 'DUPLICATE']);
  assert.deepEqual(graphRequests.map(request => request.message.toRecipients), [
    [{ emailAddress: { address: requesterAddress } }],
  ]);
  assert.equal(graphRequests[0].message.subject, 'PO Approved: SYNTHETIC-PO — Proceed to Concur PR');
  assert.match(graphRequests[0].message.body.content, /Fixture &lt;Approver&gt;/);
  assert.doesNotMatch(graphRequests[0].message.body.content, /Untrusted/);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'DELIVERED');
  assert.equal(records[0].recipient_email, '');
  assert.equal(po.status, approval.status);
});

test('unverified recipients leave a single observable hold without reaching Graph', async () => {
  for (const [options, reason] of [
    [{ missingRequester: true }, 'REQUESTER_PROFILE_UNVERIFIED'],
    [{ requesterEmail: ' REQUESTER@splservices.com.au ' }, 'REQUESTER_EMAIL_INVALID'],
    [{ requesterEmail: 'bad-address' }, 'REQUESTER_EMAIL_INVALID'],
    [{ authEmail: 'mismatch@example.test' }, 'REQUESTER_PROFILE_UNVERIFIED'],
    [{ profileReadError: true }, 'REQUESTER_LOOKUP_FAILED'],
  ]) {
    const { responses, graphRequests, records } = await runEdgeFixture({
      ...options,
      exercise: async invoke => [await invoke(), await invoke()],
    });
    assert.deepEqual(await responses[0].json(), { success: false, status: 'HELD', reason });
    assert.equal((await responses[1].json()).status, 'DUPLICATE');
    assert.equal(graphRequests.length, 0);
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'FAILED');
    assert.equal(records[0].last_error, reason);
    assert.equal(records[0].recipient_email, '');
  }
});

test('old placeholders, unauthorized or historical approvals, and legacy attempts cannot send', async () => {
  for (const [options, expectedStatus] of [
    [{ exercise: invoke => Promise.all([invoke({ to: ['requester@splservices.com.au'], subject: 'Fixture', html: '<p>Fixture</p>' })]) }, 422],
    [{ exercise: invoke => Promise.all([invoke(requestedEmail, 'invalid-session')]) }, 401],
    [{ stale: true }, 403],
    [{ unrelatedDecision: true }, 403],
    [{ legacyAttempt: true }, 200],
  ]) {
    const { responses, graphRequests, records } = await runEdgeFixture(options);
    assert.equal(responses[0].status, expectedStatus);
    assert.equal(graphRequests.length, 0);
    assert.equal(records.length, 0);
  }
});

test('an uncertain Graph submission is recorded and never blindly retried', async () => {
  const { responses, graphRequests, records } = await runEdgeFixture({
    graphFailure: true,
    exercise: async invoke => [await invoke(), await invoke()],
  });
  assert.equal(responses[0].status, 400);
  assert.equal((await responses[1].json()).status, 'DUPLICATE');
  assert.equal(graphRequests.length, 1);
  assert.equal(records[0].status, 'FAILED');
  assert.equal(records[0].last_error, 'GRAPH_SUBMISSION_UNCONFIRMED');
});
