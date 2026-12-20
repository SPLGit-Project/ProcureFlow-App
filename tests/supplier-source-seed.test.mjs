import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { test } from 'node:test';
const fixture = await readFile('tests/supplier-source-reports-rls.sql','utf8');
const migration = await readFile('supabase/migrations/20261218024200_supplier_source_reports.sql','utf8');
const prefix = fixture.split('\\ir ')[0].replace(/\\set ON_ERROR_STOP on\r?\n/,'');
for (const exact of [true,false]) {
 test('reviewed Host seed '+(exact?'matches':'rejects changed metadata'),async t=>{
  const db=new PGlite();t.after(()=>db.close());await db.exec(prefix);
  await db.exec(`insert into public.suppliers values ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  insert into public.email_ingestion_queue values
  ('ec5148dc-0732-4adb-aaa1-7ec0b187bd26','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  '${exact?'HOST SOH REPORT - 14.12.2026.xlsx':'Changed.xlsx'}','2026-12-14','2026-12-13 22:36:14+00','PROCESSED','fixture-path');`);
  await db.exec(migration);
  const rows=(await db.query('select attachment_name,content_sha256,byte_size,reviewed_by from public.supplier_source_reports')).rows;
  assert.equal(rows.length,exact?1:0);
  if(exact)assert.deepEqual(rows[0],{attachment_name:'HOST SOH REPORT - 14.12.2026.xlsx',content_sha256:'51fff49fbea4d79259561569601b732fce3760630d667850e6fccb28e4bf709a',byte_size:43863,reviewed_by:null});
 });
}
