import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

const { transpileModule, ScriptTarget } = createRequire(resolve('package.json'))('typescript');
const source = await readFile(
  new URL('../supabase/functions/escalate-overdue-pos/index.ts', import.meta.url),
  'utf8',
);
const { outputText } = transpileModule(
  source.replace(/^import \{ createClient \} from "jsr:@supabase\/supabase-js@2";\r?\n/m, ''),
  { compilerOptions: { target: ScriptTarget.ES2022 } },
);

const fixtureBearer = 'fixture-only';
const sites = [
  'adelaide', 'albury', 'brisbane', 'cairns', 'classic-linen', 'holdings',
  'mackay', 'melbourne', 'perth-belmont', 'perth-maddington', 'sydney',
];
const checked = (siteId, eligibleCount = 0) => ({ siteId, status: 'checked', eligibleCount });

function setup({
  configuredSites = sites, failedSite, failWorkflowRead = false, failStagedRouteRead = false,
  eligibleBySite = {}, stagedSites = [], pausedSites = [], stagedResults = {}, slaBySite = {}, legacyClaimGone = false,
} = {}) {
  const reads = [];
  const mutations = [];
  const legacyCutoffs = new Map();
  let clientCalls = 0;
  let handler;

  function createClient() {
    clientCalls += 1;

    return {
      from(table) {
        const filters = new Map();
        const query = {
          select() { return query; },
          eq(column, value) { filters.set(column, value); return query; },
          is(column, value) { filters.set(column, value); return query; },
          lt(column, value) { filters.set(column, value); return query; },
          or(value) { filters.set('stage-or', value); return query; },
          then(ready) {
            if (table === 'site_approval_workflows') {
              reads.push('workflows');
              assert.deepEqual([...filters], [['is_active', true], ['escalation_mode', 'AUTO']]);
              return ready({
                data: failWorkflowRead ? null : configuredSites.map((site_id) => ({
                  site_id, escalation_sla_hours: slaBySite[site_id] ?? 72,
                })),
                error: failWorkflowRead ? { code: 'FIXTURE_ERROR' } : null,
              });
            }

            if (table === 'po_escalation_stage_routes') {
              reads.push('stage-routes');
              assert.deepEqual([...filters], []);
              return ready(failStagedRouteRead
                ? { data: null, error: { code: 'FIXTURE_ERROR' } }
                : {
                    data: [
                      ...stagedSites.map((site_id) => ({ site_id, enabled: true })),
                      ...pausedSites.map((site_id) => ({ site_id, enabled: false })),
                    ],
                    error: null,
                  });
            }

            const siteId = filters.get('site_id');
            reads.push(siteId);
            assert.deepEqual([...filters], [
              ['site_id', siteId], ['status', 'PENDING_APPROVAL'], ['escalated_at', null], ['created_at', filters.get('created_at')],
              stagedSites.includes(siteId) ? ['stage-or', filters.get('stage-or')] : ['approval_escalation_stage', null],
            ]);
            assert.ok(Number.isFinite(new Date(filters.get('created_at')).valueOf()));
            if (stagedSites.includes(siteId)) {
              assert.match(filters.get('stage-or'), /^approval_escalation_stage\.is\.null,and\(approval_escalation_stage\.eq\.INTERMEDIATE,created_at\.lt\./);
            }
            if (!stagedSites.includes(siteId)) legacyCutoffs.set(siteId, filters.get('created_at'));
            return ready(siteId === failedSite
              ? { data: null, error: { code: 'FIXTURE_ERROR' } }
              : { data: eligibleBySite[siteId] ?? [], error: null });
          },
          update() {
            if (!legacyClaimGone) throw new Error('Unexpected update during preflight');
            return query;
          },
          async maybeSingle() {
            const siteId = filters.get('site_id');
            assert.ok(legacyCutoffs.has(siteId));
            assert.equal(filters.get('created_at'), legacyCutoffs.get(siteId));
            mutations.push(filters.get('id'));
            return { data: null, error: null };
          },
        };

        assert.ok(['site_approval_workflows', 'po_escalation_stage_routes', 'po_requests'].includes(table));
        return query;
      },
      async rpc(name, args) {
        assert.equal(name, 'claim_po_escalation_stage_v1');
        assert.ok(Number.isFinite(new Date(args.p_checked_at).valueOf()));
        assert.ok(stagedSites.includes(args.p_site_id));
        mutations.push(args.p_po_id);
        const value = stagedResults[args.p_po_id];
        return value === 'ERROR'
          ? { data: null, error: { code: 'FIXTURE_ERROR' } }
          : { data: value ?? null, error: null };
      },
    };
  }

  const runtime = {
    env: {
      get(name) {
        if (name === 'SUPABASE_SERVICE_ROLE_KEY') return fixtureBearer;
        if (name === 'SUPABASE_URL') return 'https://supabase.fixture.invalid';
        throw new Error('Unexpected environment lookup');
      },
    },
    serve(callback) { handler = callback; },
  };
  new Function('createClient', 'Deno', 'console', outputText)(createClient, runtime, { error() {} });

  async function invoke(token = fixtureBearer) {
    const response = await handler(new Request('https://workflow.fixture.invalid', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
    }));
    return { status: response.status, body: await response.json() };
  }

  return { invoke, reads, mutations, clientCalls: () => clientCalls };
}

test('rejects a wrong bearer before creating a database client', async () => {
  const fixture = setup();
  assert.deepEqual(await fixture.invoke('wrong-fixture-value'), {
    status: 401, body: { error: 'NOT_AUTHORIZED' },
  });
  assert.equal(fixture.clientCalls(), 0);
});

test('distinguishes no configured workflows and an empty sweep across all sites', async () => {
  const unconfigured = setup({ configuredSites: [] });
  const noWorkflows = await unconfigured.invoke();
  assert.equal(noWorkflows.status, 200);
  assert.equal(noWorkflows.body.outcome, 'NO_ACTIVE_AUTO_WORKFLOWS');
  assert.deepEqual(noWorkflows.body.siteReads, []);
  assert.deepEqual(unconfigured.reads, ['workflows', 'stage-routes']);

  const empty = setup();
  const noCandidates = await empty.invoke();
  assert.equal(noCandidates.status, 200);
  assert.equal(noCandidates.body.outcome, 'NO_ELIGIBLE_POS');
  assert.deepEqual(noCandidates.body.siteReads, sites.map((site) => checked(site)));
  assert.deepEqual(empty.reads, ['workflows', 'stage-routes', ...sites]);
  assert.deepEqual(empty.mutations, []);
});

test('reports a failed workflow configuration read as HTTP 503', async () => {
  const fixture = setup({ failWorkflowRead: true });
  assert.deepEqual(await fixture.invoke(), {
    status: 503, body: { success: false, error: 'WORKFLOW_READ_FAILED' },
  });
  assert.deepEqual(fixture.reads, ['workflows']);
  assert.deepEqual(fixture.mutations, []);
});

test('a failed Melbourne read prevents writes even when Albury has an eligible PO', async () => {
  const fixture = setup({
    failedSite: 'melbourne',
    eligibleBySite: { albury: [{ id: 'eligible-albury-fixture' }] },
  });
  assert.deepEqual(await fixture.invoke(), {
    status: 503,
    body: {
      success: false,
      error: 'SITE_PO_READ_FAILED',
      siteReads: sites.map((siteId) => siteId === 'melbourne'
        ? { siteId, status: 'read_failed' }
        : checked(siteId, siteId === 'albury' ? 1 : 0)),
    },
  });
  assert.deepEqual(fixture.reads, ['workflows', 'stage-routes', ...sites]);
  assert.deepEqual(fixture.mutations, []);
});


test('failed route preflight stops all claims', async () => {
  const fixture = setup({ failStagedRouteRead: true });
  assert.deepEqual(await fixture.invoke(), {
    status: 503, body: { success: false, error: 'STAGED_ROUTE_READ_FAILED' },
  });
  assert.deepEqual(fixture.reads, ['workflows', 'stage-routes']);
  assert.deepEqual(fixture.mutations, []);
});

test('transition handoffs are delegated to the locked claim and a failed claim is visible', async () => {
  const fixture = setup({
    stagedSites: ['albury', 'melbourne'],
    eligibleBySite: { albury: [{ id: 'fixture-1' }, { id: 'fixture-2' }], melbourne: [{ id: 'fixture-3' }] },
    stagedResults: { 'fixture-1': 'INTERMEDIATE', 'fixture-2': 'FINAL', 'fixture-3': 'ERROR' },
  });
  const response = await fixture.invoke();
  assert.equal(response.status, 503);
  assert.equal(response.body.outcome, 'PO_CLAIM_FAILED');
  assert.equal(response.body.intermediateCount, 1);
  assert.equal(response.body.escalatedCount, 1);
  assert.deepEqual(response.body.failedClaimSiteIds, ['melbourne']);
  assert.deepEqual(fixture.mutations, ['fixture-1', 'fixture-2', 'fixture-3']);
});

test('an opted-in site with a different final SLA fails preflight before any candidate reads', async () => {
  const fixture = setup({ stagedSites: ['melbourne'], slaBySite: { melbourne: 96 } });
  assert.deepEqual(await fixture.invoke(), {
    status: 503, body: { success: false, error: 'STAGED_ROUTE_REQUIRES_72_HOUR_FINAL_SLA' },
  });
  assert.deepEqual(fixture.reads, ['workflows', 'stage-routes']);
  assert.deepEqual(fixture.mutations, []);
});

test('legacy update rechecks the same configured cutoff and skips a now-ineligible order', async () => {
  const fixture = setup({
    eligibleBySite: { albury: [{ id: 'fixture-legacy-order' }] },
    slaBySite: { albury: 96 },
    legacyClaimGone: true,
  });
  const response = await fixture.invoke();
  assert.equal(response.status, 200);
  assert.equal(response.body.escalatedCount, 0);
  assert.deepEqual(fixture.mutations, ['fixture-legacy-order']);
});

test('a paused site reports the hold and cannot fall through to a legacy escalation', async () => {
  const fixture = setup({
    pausedSites: ['melbourne'],
    eligibleBySite: { melbourne: [{ id: 'fixture-paused-order' }] },
  });
  const response = await fixture.invoke();
  assert.equal(response.status, 200);
  assert.equal(response.body.outcome, 'NO_ELIGIBLE_POS');
  assert.deepEqual(response.body.siteReads.find((candidate) => candidate.siteId === 'melbourne'), {
    siteId: 'melbourne', status: 'paused',
  });
  assert.deepEqual(fixture.reads, ['workflows', 'stage-routes', ...sites.filter((id) => id !== 'melbourne')]);
  assert.deepEqual(fixture.mutations, []);
});
