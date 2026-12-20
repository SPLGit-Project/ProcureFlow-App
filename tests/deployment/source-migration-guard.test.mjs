import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSourceMigrationPlan as check } from '../../scripts/check_source_migration_plan.mjs';
const expected='20261218030000_atomic_supplier_source_review.sql';
const plan=(migrations=[],other={})=>JSON.stringify({dryRun:true,upToDate:!migrations.length,migrations,seeds:[],roles:[],...other});
test('permits only the reviewed source migration or a confirmed up-to-date plan',()=>{assert.deepEqual(check(plan([expected]),'DRY RUN'),[expected]);assert.deepEqual(check(plan(),'DRY RUN'),[])});
test('fails closed for other migrations, seeds, roles, duplicates and malformed preview',()=>{for(const raw of [plan(['other.sql']),plan([expected,'other.sql']),plan([expected,expected]),plan([],{seeds:['seed.sql']}),plan([],{roles:['roles.sql']}),plan([],{dryRun:false}),plan([],{upToDate:false}),JSON.stringify({dryRun:true,migrations:[]}),'{bad json'])assert.throws(()=>check(raw,'DRY RUN'))});
test('does not interpret disabled migration execution as an up-to-date release',()=>assert.throws(()=>check(plan(),'Skipping migrations because it is disabled')));
import { readFile } from 'node:fs/promises';
test('source release verifies the linked preview immediately before applying migrations', async () => {
 const workflow=await readFile('.github/workflows/deploy-supabase.yml','utf8');
 assert.match(workflow, /- name: Guard source-only migration plan[\s\S]*?if: steps\.scope\.outputs\.source_reports_only == 'true'[\s\S]*?supabase db push --linked --dry-run --skip-vault --output-format json[\s\S]*?node scripts\/check_source_migration_plan\.mjs[\s\S]*?- name: Apply pending migrations/);
 const guard=workflow.indexOf('- name: Guard source-only migration plan');
 const apply=workflow.indexOf('- name: Apply pending migrations',guard);
 assert.equal((workflow.slice(guard,apply).match(/- name:/g) || []).length,1);
});
test('classifier keeps the source guard and its test in the source-only release', async () => {
 const workflow=await readFile('.github/workflows/deploy-supabase.yml','utf8');
 assert.match(workflow, /scripts\/check_source_migration_plan\.mjs\|tests\/deployment\/source-migration-guard\.test\.mjs\) ;;/);
});
