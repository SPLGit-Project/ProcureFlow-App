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
 assert.match(workflow, /scripts\/check_source_migration_plan\.mjs\|tests\/deployment\/source-migration-guard\.test\.mjs\) source_guard_change=true ;;/);
});

import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile as readText, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('actual source classifier rejects guard-only and mixed unrelated releases', async () => {
 const workflow=await readText('.github/workflows/deploy-supabase.yml','utf8');
 const start=workflow.indexOf('          source_change=false');
 const end=workflow.indexOf('          # Keep the normal linked migration steps',start);
 assert.ok(start>=0 && end>start);
 const classifier=workflow.slice(start,end).split('\n').map(line=>line.replace(/^          /,'')).join('\n');
 const shell=process.platform==='win32'?path.join(process.env.LOCALAPPDATA,'Programs/Git/bin/bash.exe'):'bash';
 const temp=await mkdtemp(path.join(tmpdir(),'pf-scope-'));
 try {
  for(const [paths,expected] of [
   [['scripts/check_source_migration_plan.mjs'],1],
   [['tests/deployment/source-migration-guard.test.mjs'],1],
   [['scripts/check_source_migration_plan.mjs','supabase/migrations/unrelated.sql'],1],
   [['scripts/check_source_migration_plan.mjs','supabase/functions/review-supplier-source-report/index.ts'],0],
   [['supabase/functions/review-supplier-source-report/index.ts','supabase/migrations/unrelated.sql'],1],
  ]) {
   const run=spawnSync(shell,['-c',classifier],{encoding:'utf8',env:{...process.env,changed_paths:paths.join('\n'),GITHUB_OUTPUT:'/dev/null'}});
   assert.equal(run.status,expected,`${paths.join(', ')} ${run.stderr}`);
  }
 } finally {await rm(temp,{recursive:true,force:true});}
});

test('source plan mode executes the guard and prevents every deployment mutation', async () => {
 const workflow=await readText('.github/workflows/deploy-supabase.yml','utf8');
 assert.match(workflow,/source_plan_only:[\s\S]*?default: false/);
 assert.match(workflow,/if: steps\.scope\.outputs\.source_reports_only == 'true' \|\| inputs\.source_plan_only == true/);
 const steps=workflow.replace(/\r\n/g,'\n').split(/\n      - name: /);
 for(const name of ['Apply pending migrations','Set Azure AD service principal secrets on edge function','Deploy azure-db-proxy edge function','Deploy the notification email edge function','Deploy the supplier source download function','Deploy the supplier source review function']) {
  const step=steps.find(s=>s.startsWith(name+'\n'));assert.ok(step,name);assert.match(step,/if: inputs\.plan_only != true && inputs\.source_plan_only != true/,name);
 }
 const genericPreview=steps.find(s=>s.startsWith('Preview pending migrations\n'));
 assert.match(genericPreview,/inputs\.source_plan_only != true/);
});
