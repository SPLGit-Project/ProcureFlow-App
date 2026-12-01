import assert from 'node:assert/strict';
import test from 'node:test';
import {
  verifyEvent, verifyPhase, verifyMain, verifyOwnerApproval, verifyPreviewReceipt,
  verifyFiles, verifyPreview, verifyAfterLedger, applyArgs, previewArgs,
} from '../scripts/procureflow_site_tracking_db_release.mjs';

const repo = 'SPLGit-Project/ProcureFlow-App';
const owner = {login:'SPLGit-Project', id:175673206};
const sha = 'a'.repeat(40);
const previewId = '12345678';
const applyId = '12345679';
const now = Date.parse('2026-12-01T01:00:00Z');
const event = {GITHUB_ACTIONS:'true',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REPOSITORY:repo,
  GITHUB_REF:'refs/heads/main',GITHUB_REF_PROTECTED:'true',GITHUB_SHA:sha,REVIEWED_SHA:sha,
  GITHUB_ACTOR:owner.login,GITHUB_ACTOR_ID:String(owner.id),GITHUB_TRIGGERING_ACTOR:owner.login,
  GITHUB_RUN_ID:applyId,GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'apply',RELEASE_PHASE:'apply',REVIEWED_PREVIEW_RUN_ID:previewId};
const approvals = [{state:'approved',environments:[{name:'ProcureFlow-PROD-DB-Only'}],user:owner}];
const run = {id:Number(previewId),status:'completed',conclusion:'success',head_sha:sha,head_branch:'main',
  repository:{full_name:repo},event:'workflow_dispatch',run_attempt:1,path:'.github/workflows/procureflow-prod-db-only.yml@main',
  actor:owner,triggering_actor:owner,updated_at:new Date(now-60000).toISOString()};
const preview = {name:'preview',status:'completed',conclusion:'success',run_id:Number(previewId),head_sha:sha,
  steps:[{name:'Preview exact site-tracking migration',status:'completed',conclusion:'success'}]};
const skip = {name:'apply',status:'completed',conclusion:'skipped'};
const jobs = {total_count:2,jobs:[preview,skip]};
const migration = '20261201000000_site_request_tracking_v1.sql';

test('manual protected main and exact sole owner/run/phase required',()=>{
  verifyEvent(event);
  assert.equal(verifyPhase(event),'apply');
  verifyMain({name:'main',protected:true,commit:{sha}},sha);
  for (const patch of [{GITHUB_REF_PROTECTED:'false'},{GITHUB_EVENT_NAME:'push'},{GITHUB_SHA:'b'.repeat(40)},
      {GITHUB_ACTOR_ID:'1'},{GITHUB_TRIGGERING_ACTOR:'other'},{GITHUB_RUN_ATTEMPT:'2'}])
    assert.throws(()=>verifyEvent({...event,...patch}),/WRONG_REVIEWED_REF/);
  assert.throws(()=>verifyPhase({...event,REVIEWED_PREVIEW_RUN_ID:applyId}),/WRONG_APPROVAL_STAGE/);
  assert.throws(()=>verifyPhase({...event,GITHUB_JOB:'preview'}),/WRONG_APPROVAL_STAGE/);
  assert.throws(()=>verifyMain({name:'main',protected:true,commit:{sha:'b'.repeat(40)}},sha),/REVIEWED_MAIN_MOVED/);
});

test('observable owner approval on exact environment; missing, wrong or rejected state fails closed',()=>{
  verifyOwnerApproval(approvals);
  for (const bad of [[],[{...approvals[0],state:'rejected'}],[{...approvals[0],user:{...owner,id:1}}],
     [{...approvals[0],environments:[{name:'Production'}]}],[...approvals,...approvals]])
    assert.throws(()=>verifyOwnerApproval(bad),/OWNER_APPROVAL_NOT_VERIFIED/);
});

test('same-SHA manual preview with success and no apply execution required',()=>{
  verifyPreviewReceipt(run,jobs,approvals,previewId,sha,now);
  for (const patch of [{head_sha:'b'.repeat(40)},{path:'.github/workflows/escalate-overdue-pos.yml'},
     {run_attempt:2},{conclusion:'failure'},{updated_at:new Date(now-25*3600000).toISOString()},
     {triggering_actor:{...owner,id:1}}, {head_branch:'review/other'}])
    assert.throws(()=>verifyPreviewReceipt({...run,...patch},jobs,approvals,previewId,sha,now),/PREVIEW_RECEIPT_NOT_VERIFIED/);
  for(const altered of [{total_count:2,jobs:[preview,{...skip,conclusion:'success'}]},
      {total_count:1,jobs:[{...preview,steps:[]}]},{total_count:1,jobs:[{...preview,head_sha:'b'.repeat(40)}]},
      {total_count:3,jobs:[preview,skip]}])
    assert.throws(()=>verifyPreviewReceipt(run,altered,approvals,previewId,sha,now),/PREVIEW_RECEIPT_NOT_VERIFIED/);
  assert.throws(()=>verifyPreviewReceipt(run,jobs,[],previewId,sha,now),/OWNER_APPROVAL_NOT_VERIFIED/);
});

test('one pinned migration, dry-run, Vault skipped, and strict post-apply gate',()=>{
  const set = new Set(['20261126093513']);
  verifyFiles(['20261126093513_a.sql',migration],set);
  assert.throws(()=>verifyFiles(['20261126093513_a.sql',migration,'20261201000001_extra.sql'],set),/MIGRATION_FILESET_MISMATCH/);
  assert.deepEqual(previewArgs('/scratch'),['db','push','--linked','--dry-run','--skip-vault','--workdir','/scratch']);
  assert.deepEqual(applyArgs('/scratch'),['db','push','--linked','--skip-vault','--yes','--workdir','/scratch']);
  verifyPreview('DRY RUN: Would push these migrations:\n * '+migration);
  assert.throws(()=>verifyPreview('DRY RUN: Would push these migrations:\n * '+migration+'\n * 20261201000001_extra.sql'),/CLI_SCOPE_MISMATCH/);
  assert.throws(()=>verifyPreview('Would push these migrations:\n * '+migration),/CLI_SCOPE_MISMATCH/);
  assert.throws(()=>verifyAfterLedger([{version:'20261201000000',name:'site_request_tracking_v1'}]),/AFTER_LEDGER_NOT_CONFIRMED/);
});
