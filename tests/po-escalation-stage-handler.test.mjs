import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

const { transpileModule, ScriptTarget } = createRequire(resolve('package.json'))('typescript');
const source = await readFile(new URL('../supabase/functions/escalate-overdue-pos/index.ts', import.meta.url), 'utf8');
const { outputText } = transpileModule(
  source.replace(/^import \{ createClient \} from "jsr:@supabase\/supabase-js@2";\r?\n/m, ''),
  { compilerOptions: { target: ScriptTarget.ES2022 } },
);

const token = 'scheduler-fixture-only';
const databaseKey = 'database-fixture-only';
const databaseUrl = 'https://database.fixture.invalid';
const now = '2025-01-10T00:00:00.000Z';
const cutoff48 = '2025-01-08T00:00:00.000Z';
const cutoff72 = '2025-01-07T00:00:00.000Z';
const epoch = '2025-01-01T00:00:00.123456+00:00';
const anotherEpoch = '2025-01-02T00:00:00.654321+00:00';
const enabled = (site_id, enabled_at = epoch) => ({ site_id, enabled: true, enabled_at });
const paused = (site_id) => ({ site_id, enabled: false, enabled_at: null });
const checked = (siteId, eligibleCount = 0, missingPendingClockCount = 0, heldOldEpochCount = 0) =>
  ({ siteId, status: 'checked', eligibleCount, missingPendingClockCount, heldOldEpochCount });

class FixedDate extends Date {
  constructor(...args) {
    super(...(args.length ? args : [now]));
  }
}

function setup({
  schedulerBearer = token,
  serviceRoleKey = databaseKey,
  supabaseUrl = databaseUrl,
  sites = ['pilot'],
  routes = [enabled('pilot')],
  sla = {},
  due = {},
  missing = {},
  held = {},
  results = {},
  fail = '',
} = {}) {
  const reads = [];
  const claims = [];
  let handler;
  let clientCalls = 0;
  const environmentReads = [];

  const fixture = {
    from(table) {
      const filters = [];
      let columns;
      let options;
      const query = {
        select(value, opts) { columns = value; options = opts; return query; },
        eq(key, value) { filters.push(['eq', key, value]); return query; },
        is(key, value) { filters.push(['is', key, value]); return query; },
        not(key, op, value) { filters.push(['not', key, op, value]); return query; },
        lt(key, value) { filters.push(['lt', key, value]); return query; },
        gte(key, value) { filters.push(['gte', key, value]); return query; },
        or(value) { filters.push(['or', value]); return query; },
        then(resolve) {
          if (table === 'site_approval_workflows') {
            assert.equal(columns, 'site_id, escalation_sla_hours');
            assert.deepEqual(filters, [['eq', 'is_active', true], ['eq', 'escalation_mode', 'AUTO']]);
            reads.push('workflows');
            const data = sites.map(site_id => ({ site_id, escalation_sla_hours: sla[site_id] ?? 72 }));
            return resolve(fail === 'workflows' ? { data: null, error: {} } : { data, error: null });
          }

          if (table === 'po_escalation_stage_routes') {
            assert.equal(columns, 'site_id, enabled, enabled_at');
            assert.deepEqual(filters, []);
            reads.push('routes');
            return resolve(fail === 'routes' ? { data: null, error: {} } : { data: routes, error: null });
          }

          assert.equal(table, 'po_requests');
          assert.equal(columns, 'id');
          const siteId = filters[0]?.[2];
          const route = routes.find(candidate => candidate.site_id === siteId);
          assert.equal(route?.enabled, true, 'Excluded and paused sites must not reach PO reads');
          const fence = route.enabled_at;
          const base = [
            ['eq', 'site_id', siteId],
            ['eq', 'status', 'PENDING_APPROVAL'],
            ['is', 'escalated_at', null],
          ];
          const missingClock = options?.head && filters[3]?.[0] === 'is';
          const kind = missingClock ? 'missing' : options?.head ? 'held' : 'due';
          reads.push(siteId + ':' + kind);
          if (missingClock) {
            assert.deepEqual(options, { count: 'exact', head: true });
            assert.deepEqual(filters, [...base, ['is', 'approval_pending_since', null]]);
          } else if (options?.head) {
            assert.deepEqual(options, { count: 'exact', head: true });
            assert.deepEqual(filters, [
              ...base,
              ['not', 'approval_pending_since', 'is', null],
              ['or', 'approval_escalation_enabled_at.is.null,approval_escalation_enabled_at.neq.' +
                fence + ',approval_pending_since.lt.' + fence],
            ]);
          } else {
            assert.deepEqual(filters, [
              ...base,
              ['eq', 'approval_escalation_enabled_at', fence],
              ['gte', 'approval_pending_since', fence],
              ['lt', 'approval_pending_since', cutoff48],
              ['or', 'approval_escalation_stage.is.null,and(approval_escalation_stage.eq.INTERMEDIATE,approval_pending_since.lt.' +
                cutoff72 + ')'],
            ]);
          }
          const didFail = fail === siteId + ':' + kind;
          if (missingClock) return resolve(didFail ? { count: null, error: {} } : { count: missing[siteId] ?? 0, error: null });
          if (options?.head) return resolve(didFail ? { count: null, error: {} } : { count: held[siteId] ?? 0, error: null });
          return resolve(didFail ? { data: null, error: {} } : { data: due[siteId] ?? [], error: null });
        },
      };
      assert.ok(['site_approval_workflows', 'po_escalation_stage_routes', 'po_requests'].includes(table));
      return query;
    },
    async rpc(name, args) {
      assert.equal(name, 'claim_po_escalation_stage_v1');
      assert.equal(args.p_checked_at, now);
      assert.equal(routes.find(route => route.site_id === args.p_site_id)?.enabled, true);
      claims.push(args.p_po_id);
      const stage = results[args.p_po_id];
      return stage === 'ERROR' ? { data: null, error: {} } : { data: stage ?? null, error: null };
    },
  };
  function createClient(url, credential) {
    assert.equal(url, databaseUrl);
    assert.equal(credential, databaseKey);
    clientCalls++;
    return fixture;
  }
  const runtime = {
    env: {
      get(name) {
        environmentReads.push(name);
        if (name === 'PROCUREFLOW_PO_ESCALATION_BEARER') return schedulerBearer ?? undefined;
        if (name === 'SUPABASE_SERVICE_ROLE_KEY') return serviceRoleKey ?? undefined;
        if (name === 'SUPABASE_URL') return supabaseUrl ?? undefined;
        throw new Error('Unexpected environment lookup');
      },
    },
    serve(callback) { handler = callback; },
  };
  const blockExternalFetch = () => { throw new Error('Fixture must never send'); };
  new Function('createClient', 'Deno', 'console', 'Date', 'fetch', outputText)(
    createClient, runtime, { error() {} }, FixedDate, blockExternalFetch,
  );
  async function invoke(provided = token) {
    const response = await handler(new Request('https://workflow.fixture.invalid', {
      method: 'POST', headers: provided === null ? {} : { Authorization: 'Bearer ' + provided },
    }));
    return { status: response.status, body: await response.json() };
  }
  return { invoke, reads, claims, environmentReads, clientCalls: () => clientCalls };
}

test('rejects absent, wrong, and internal DB bearers before reading DB configuration', async () => {
  for (const supplied of [null, 'wrong-fixture-value', databaseKey]) {
    const fixture = setup();
    assert.deepEqual(await fixture.invoke(supplied), { status: 401, body: { error: 'NOT_AUTHORIZED' } });
    assert.equal(fixture.clientCalls(), 0);
    assert.deepEqual(fixture.environmentReads, ['PROCUREFLOW_PO_ESCALATION_BEARER']);
    assert.deepEqual(fixture.reads, []);
  }
});

test('rejects authentication if the scheduler bearer is absent with no internal fallback', async () => {
  const fixture = setup({ schedulerBearer: null });
  for (const supplied of [token, databaseKey]) {
    assert.deepEqual(await fixture.invoke(supplied), { status: 401, body: { error: 'NOT_AUTHORIZED' } });
  }
  assert.equal(fixture.clientCalls(), 0);
  assert.deepEqual(fixture.environmentReads, ['PROCUREFLOW_PO_ESCALATION_BEARER', 'PROCUREFLOW_PO_ESCALATION_BEARER']);
});

test('admits the scheduler bearer and passes only the internal key to the database client', async () => {
  const fixture = setup();
  assert.equal((await fixture.invoke()).status, 200);
  assert.equal(fixture.clientCalls(), 1);
  assert.deepEqual(fixture.environmentReads, ['PROCUREFLOW_PO_ESCALATION_BEARER', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
});

test('fails closed if the two credentials are equal or internal configuration is missing', async () => {
  for (const options of [{ schedulerBearer: databaseKey }, { serviceRoleKey: null }, { supabaseUrl: null }]) {
    const fixture = setup(options);
    assert.deepEqual(await fixture.invoke(options.schedulerBearer ?? token), {
      status: 503, body: { success: false, error: 'SWEEP_CONFIGURATION_INVALID' },
    });
    assert.equal(fixture.clientCalls(), 0);
    assert.deepEqual(fixture.reads, []);
  }
});

test('distinguishes no workflows, no enabled routes, and enabled routes with no eligible orders', async () => {
  const empty = setup({ sites: [], routes: [] });
  const inactive = await empty.invoke();
  assert.equal(inactive.status, 200);
  assert.equal(inactive.body.outcome, 'NO_ACTIVE_AUTO_WORKFLOWS');
  assert.deepEqual(inactive.body.siteReads, []);
  assert.deepEqual(empty.reads, ['workflows', 'routes']);

  const excluded = setup({ sites: ['site-excluded', 'site-paused'], routes: [paused('site-paused')] });
  const noPilot = await excluded.invoke();
  assert.equal(noPilot.body.outcome, 'NO_ENABLED_STAGED_ROUTES');
  assert.deepEqual(noPilot.body.siteReads, [
    { siteId: 'site-excluded', status: 'excluded' }, { siteId: 'site-paused', status: 'paused' },
  ]);
  assert.deepEqual(excluded.reads, ['workflows', 'routes']);
  assert.deepEqual(excluded.claims, []);

  const noOrders = setup();
  const noCandidates = await noOrders.invoke();
  assert.equal(noCandidates.body.outcome, 'NO_ELIGIBLE_POS');
  assert.deepEqual(noCandidates.body.siteReads, [checked('pilot')]);
});

test('missing, malformed, and future epochs stop the whole sweep before any enabled-site reads', async () => {
  for (const bad of [null, 'not-a-timestamp', '2030-01-01T00:00:00Z']) {
    const fixture = setup({
      sites: ['pilot', 'malformed'],
      routes: [enabled('pilot'), enabled('malformed', bad)],
      due: { pilot: [{ id: 'must-not-claim' }] },
    });
    assert.deepEqual(await fixture.invoke(), {
      status: 503, body: { success: false, error: 'STAGED_ROUTE_CUTOVER_INVALID' },
    });
    assert.deepEqual(fixture.reads, ['workflows', 'routes']);
    assert.deepEqual(fixture.claims, []);
  }
});

test('workflow and route metadata failures prevent all candidate claims', async () => {
  for (const [fail, error, reads] of [
    ['workflows', 'WORKFLOW_READ_FAILED', ['workflows']],
    ['routes', 'STAGED_ROUTE_READ_FAILED', ['workflows', 'routes']],
  ]) {
    const fixture = setup({ fail });
    assert.deepEqual(await fixture.invoke(), { status: 503, body: { success: false, error } });
    assert.deepEqual(fixture.reads, reads);
    assert.deepEqual(fixture.claims, []);
  }
});

test('active AUTO and the exact 72-hour final SLA are required for any enabled route', async () => {
  const notAuto = setup({ sites: [] });
  assert.deepEqual(await notAuto.invoke(), {
    status: 503, body: { success: false, error: 'STAGED_ROUTE_WITHOUT_ACTIVE_AUTO_WORKFLOW' },
  });
  const invalidSla = setup({ sla: { pilot: 71 } });
  assert.deepEqual(await invalidSla.invoke(), {
    status: 503, body: { success: false, error: 'STAGED_ROUTE_REQUIRES_72_HOUR_FINAL_SLA' },
  });
  for (const fixture of [notAuto, invalidSla]) {
    assert.deepEqual(fixture.reads, ['workflows', 'routes']);
    assert.deepEqual(fixture.claims, []);
  }
});

test('mixed scope reads only enabled epochs and returns counts without PO identifiers', async () => {
  const ids = ['fixture-intermediate-order', 'fixture-final-order', 'fixture-skipped-order'];
  const fixture = setup({
    sites: ['pilot', 'excluded', 'paused'],
    routes: [enabled('pilot'), paused('paused')],
    due: {
      pilot: ids.map(id => ({ id })),
      excluded: [{ id: 'fixture-excluded-order' }],
      paused: [{ id: 'fixture-paused-order' }],
    },
    missing: { pilot: 2 },
    held: { pilot: 3 },
    results: { [ids[0]]: 'INTERMEDIATE', [ids[1]]: 'FINAL' },
  });
  const { status, body } = await fixture.invoke();
  assert.equal(status, 200);
  assert.equal(body.outcome, 'PENDING_CLOCK_RECONCILIATION_REQUIRED');
  assert.deepEqual(body.siteReads, [
    checked('pilot', 3, 2, 3),
    { siteId: 'excluded', status: 'excluded' },
    { siteId: 'paused', status: 'paused' },
  ]);
  assert.equal(body.intermediateCount, 1);
  assert.equal(body.escalatedCount, 1);
  assert.equal(body.failedClaimSiteCount, 0);
  assert.deepEqual(fixture.reads, ['workflows', 'routes', 'pilot:missing', 'pilot:held', 'pilot:due']);
  assert.deepEqual(fixture.claims, ids);
  assert.doesNotMatch(JSON.stringify(body), /fixture-[^"]+-order/);
});

test('a candidate or hold count read failure prevents all claims, even at another enabled site', async () => {
  for (const kind of ['due', 'held', 'missing']) {
    const fixture = setup({
      sites: ['pilot', 'other'],
      routes: [enabled('pilot'), enabled('other', anotherEpoch)],
      due: { pilot: [{ id: 'must-not-claim' }] },
      fail: 'other:' + kind,
    });
    assert.deepEqual(await fixture.invoke(), {
      status: 503,
      body: {
        success: false,
        error: 'SITE_PO_READ_FAILED',
        siteReads: [checked('pilot', 1), { siteId: 'other', status: 'read_failed' }],
      },
    });
    assert.deepEqual(fixture.claims, []);
  }
});

test('a failed locked claim is visible without emitting order identifiers or losing confirmed totals', async () => {
  const fixture = setup({
    sites: ['pilot', 'other'],
    routes: [enabled('pilot'), enabled('other', anotherEpoch)],
    due: { pilot: [{ id: 'fixture-claimed-order' }], other: [{ id: 'fixture-failed-order' }] },
    results: { 'fixture-claimed-order': 'INTERMEDIATE', 'fixture-failed-order': 'ERROR' },
  });
  const { status, body } = await fixture.invoke();
  assert.equal(status, 503);
  assert.equal(body.outcome, 'PO_CLAIM_FAILED');
  assert.equal(body.intermediateCount, 1);
  assert.equal(body.escalatedCount, 0);
  assert.equal(body.failedClaimSiteCount, 1);
  assert.doesNotMatch(JSON.stringify(body), /fixture-[^"]+-order/);
});
