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
  missingClockBySite = {}, failedClockSite,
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
        let selectOptions;
        const query = {
          select(_columns, options) { selectOptions = options; return query; },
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
            const staged = stagedSites.includes(siteId);
            const pendingFilters = [['site_id', siteId], ['status', 'PENDING_APPROVAL'], ['escalated_at', null]];
            if (selectOptions?.head) {
              assert.equal(staged, true);
              assert.deepEqual(selectOptions, { count: 'exact', head: true });
              assert.deepEqual([...filters], [...pendingFilters, ['approval_pending_since', null]]);
              reads.push(siteId + ':clock');
              return ready(siteId === failedClockSite
                ? { count: null, error: { code: 'FIXTURE_ERROR' } }
                : { count: missingClockBySite[siteId] ?? 0, error: null });
            }

            reads.push(siteId);
            const clockColumn = staged ? 'approval_pending_since' : 'created_at';
            const cutoff = filters.get(clockColumn);
            assert.deepEqual([...filters], [
              ...pendingFilters, [clockColumn, cutoff],
              staged ? ['stage-or', filters.get('stage-or')] : ['approval_escalation_stage', null],
            ]);
            assert.ok(Number.isFinite(new Date(cutoff).valueOf()));
            if (staged) {
              const final = /^approval_escalation_stage\.is\.null,and\(approval_escalation_stage\.eq\.INTERMEDIATE,approval_pending_since\.lt\.(.+)\)$/.exec(filters.get('stage-or'));
              assert.ok(final);
              assert.equal(Date.parse(cutoff) - Date.parse(final[1]), 24 * 60 * 60 * 1000);
            } else {
              legacyCutoffs.set(siteId, cutoff);
            }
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

test('reports legacy pending rows with unknown entry time without claiming them', async () => {
  const fixture = setup({
    configuredSites: ['melbourne'], stagedSites: ['melbourne'],
    missingClockBySite: { melbourne: 2 },
  });
  const { status, body } = await fixture.invoke();
  assert.equal(status, 200);
  assert.equal(body.outcome, 'PENDING_CLOCK_RECONCILIATION_REQUIRED');
  assert.deepEqual(body.siteReads, [{ ...checked('melbourne'), missingPendingClockCount: 2 }]);
  assert.deepEqual(fixture.mutations, []);
});

test('unknown-clock rows remain held while an independently timed order can be claimed', async () => {
  const fixture = setup({
    configuredSites: ['melbourne'], stagedSites: ['melbourne'],
    missingClockBySite: { melbourne: 1 },
    eligibleBySite: { melbourne: [{ id: 'known-entry-order' }] },
    stagedResults: { 'known-entry-order': 'INTERMEDIATE' },
  });
  const { status, body } = await fixture.invoke();
  assert.equal(status, 200);
  assert.equal(body.outcome, 'PENDING_CLOCK_RECONCILIATION_REQUIRED');
  assert.equal(body.intermediateCount, 1);
  assert.deepEqual(body.siteReads, [{ ...checked('melbourne', 1), missingPendingClockCount: 1 }]);
  assert.deepEqual(fixture.mutations, ['known-entry-order']);
});

test('a failed pending-clock coverage read stops every claim before any writes', async () => {
  const fixture = setup({
    stagedSites: ['melbourne'], failedClockSite: 'melbourne',
    eligibleBySite: { albury: [{ id: 'legacy-due-order' }] },
  });
  const { status, body } = await fixture.invoke();
  assert.equal(status, 503);
  assert.equal(body.error, 'SITE_PO_READ_FAILED');
  assert.deepEqual(body.siteReads.find((site) => site.siteId === 'melbourne'), {
    siteId: 'melbourne', status: 'read_failed',
  });
  assert.deepEqual(fixture.mutations, []);
});
