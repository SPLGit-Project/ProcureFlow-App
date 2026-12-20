import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const migration = await readFile(new URL('../supabase/migrations/20261218023947_catalogue_last_ordered.sql', import.meta.url), 'utf8');
const uuid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const sites = { current: uuid(1), otherVisible: uuid(2), hidden: uuid(3) };
const items = { towel: uuid(10), noHistory: uuid(11), short: uuid(12), crossed: uuid(13), force: uuid(14) };

before(async () => {
  await db.exec(`
    CREATE ROLE authenticated;
    CREATE ROLE anon;
    CREATE TABLE po_requests (id uuid PRIMARY KEY, site_id uuid, status text, request_date timestamptz);
    CREATE TABLE po_lines (id uuid PRIMARY KEY, po_request_id uuid, item_id uuid, quantity_ordered int, quantity_received int);
    CREATE TABLE deliveries (id uuid PRIMARY KEY, po_request_id uuid, date timestamptz, docket_number text);
    CREATE TABLE delivery_lines (delivery_id uuid, po_line_id uuid, quantity int);
    GRANT SELECT ON po_requests, po_lines, deliveries, delivery_lines TO authenticated, anon;
    ALTER TABLE po_requests ENABLE ROW LEVEL SECURITY;
    CREATE POLICY visible_requests ON po_requests FOR SELECT TO authenticated
      USING (site_id IN ('${sites.current}', '${sites.otherVisible}'));
  `);
  await db.exec(migration);

  async function receipt(n, {
    site = sites.current, item = items.towel, day, status = 'CLOSED', quantity = 2, received = 2,
    docket = 'ACTUAL-RECEIPT', deliveryRequest = uuid(n),
  }) {
    await db.query('INSERT INTO po_requests VALUES ($1,$2,$3,$4)', [uuid(n), site, status, '2026-03-03']);
    await db.query('INSERT INTO po_lines VALUES ($1,$2,$3,2,$4)', [uuid(n), uuid(n), item, received]);
    await db.query('INSERT INTO deliveries VALUES ($1,$2,$3,$4)', [uuid(n), deliveryRequest, day, docket]);
    await db.query('INSERT INTO delivery_lines VALUES ($1,$1,$2)', [uuid(n), quantity]);
  }

  await receipt(100, { day: '2026-02-01' });
  await receipt(101, { day: '2026-02-05', status: 'RECEIVED' });
  await receipt(102, { day: '2026-02-06', status: 'ACTIVE' });
  await receipt(103, { day: '2026-02-07', status: 'VARIANCE_PENDING' });
  await receipt(104, { day: '2026-02-08', status: 'CANCELLED' });
  await receipt(105, { day: '2026-02-09', docket: ' ADMIN-FORCE-2026-02-09 ' });
  await receipt(106, { day: '2026-02-10', quantity: 0 });
  await receipt(107, { day: '2026-02-11', item: items.short, quantity: 1, received: 1 });
  await receipt(108, { day: '2026-02-12', item: items.crossed, deliveryRequest: uuid(100) });
  await receipt(109, { day: '2026-02-13', site: sites.otherVisible });
  await receipt(110, { day: '2026-02-14', site: sites.hidden });
  await receipt(111, { day: '2026-02-15', item: items.force, docket: 'ADMIN-FORCE-2026-02-15' });
  await receipt(112, { day: '2026-02-16', status: 'DRAFT', item: items.noHistory });
  await receipt(113, { day: '2026-02-05T13:01:00Z' });
});
after(async () => db.close());

const dates = async (siteIds) => (await db.query(
  'SELECT public.get_catalogue_last_ordered($1::uuid[]) AS dates', [siteIds]
)).rows[0].dates;

test('uses last dated completed receipt and keeps no-history, partial, force and cross-request lines absent', async () => {
  await db.exec('SET ROLE authenticated');
  try {
    const result = await dates([sites.current]);
    assert.deepEqual(Object.keys(result), [items.towel]);
    assert.equal(result[items.towel], '2026-02-06');
  } finally {
    await db.exec('RESET ROLE');
  }
});

test('constrains aggregate to selected sites and preserves request-level visibility', async () => {
  await db.exec('SET ROLE authenticated');
  try {
    assert.deepEqual(await dates([]), {});
    assert.deepEqual(await dates([sites.hidden]), {});
    assert.equal((await dates([sites.current, sites.otherVisible, sites.hidden]))[items.towel].slice(0, 10), '2026-02-13');
  } finally {
    await db.exec('RESET ROLE');
  }
});

test('requires authenticated execute permission', async () => {
  await db.exec('SET ROLE anon');
  try {
    await assert.rejects(dates([sites.current]), /permission denied for function get_catalogue_last_ordered/);
  } finally {
    await db.exec('RESET ROLE');
  }
});
