import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = 'yasosgkznoxamysutxfc';
const repo = 'SPLGit-Project/ProcureFlow-App';
const branch = 'refs/heads/main';
const owner = 'SPLGit-Project';
const ownerId = '175673206';
const releaseEnvironment = 'ProcureFlow-PROD-DB-Only';
const workflowPath = '.github/workflows/procureflow-prod-db-only.yml';
const previewStep = 'Preview exact site-tracking migration';
const runIdFormat = /^[1-9][0-9]{5,14}$/;
const previewLifetimeMs = 24 * 60 * 60 * 1000;
const readRef = '20261126093513';
const old = '20261126000000_teams_bot_installations.sql';
const restoredOld = '20261126001351_20261126000000_teams_bot_installations.sql';
const restoredMissing = '20261126093513_sydney_teams_dispatch_claims.sql';
const newFile = '20261201000000_site_request_tracking_v1.sql';
const expected = Object.freeze({
  versionCount: 106,
  versionSetHash: 'b1634bb6c84d0586cc668a518ee1536ef6f151a8ed89979143f1464299afe51a',
  oldHash: '41d6d1f45ea450bd8943f20f3da549d53693872ca85d82fcdb5b3907fd628294',
  missingHash: 'ed3b7f0745018765bdfdeeaa62a9ca00362e1ed7123e5e5cfba2a5b857020097',
  candidateHash: 'a865accda21a039d5e2c3a64540d795c7a800818338239ba567fe11f7484c1c3',
});
const sha256 = data => createHash('sha256').update(data).digest('hex');
const fail = code => { throw new Error(code); };
const auditCodes = new Set([
  'WRONG_REVIEWED_REF', 'WRONG_CHECKOUT', 'CI_CREDENTIAL_NOT_AVAILABLE', 'INVALID_PRODUCTION_TARGET',
  'LEDGER_READ_FAILED', 'LEDGER_CHANGED', 'EXPECTED_OLD_SOURCE_DIFFERS', 'EXPECTED_CANDIDATE_DIFFERS',
  'CONFIDENTIAL_LEDGER_HASH_MISMATCH', 'MIGRATION_FILESET_MISMATCH', 'CLI_VERSION_MISMATCH',
  'CLI_LINK_NOT_VERIFIED', 'CLI_PREVIEW_NOT_VERIFIED', 'CLI_SCOPE_MISMATCH',
  'WRONG_APPROVAL_STAGE', 'APPLY_NOT_CONFIRMED', 'AFTER_LEDGER_NOT_CONFIRMED',
  'GITHUB_REVIEW_METADATA_UNAVAILABLE', 'OWNER_APPROVAL_NOT_VERIFIED',
  'PREVIEW_RECEIPT_NOT_VERIFIED', 'REVIEWED_MAIN_MOVED',
]);
const knownMigration = /^(\d{14})_[a-zA-Z0-9_-]+\.sql$/;

export function verifyEvent(env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
      || env.GITHUB_REPOSITORY !== repo || env.GITHUB_REF !== branch || env.GITHUB_REF_PROTECTED !== 'true'
      || !env.REVIEWED_SHA || !/^[0-9a-f]{40}$/.test(env.REVIEWED_SHA)
      || env.GITHUB_SHA !== env.REVIEWED_SHA || env.GITHUB_ACTOR_ID !== ownerId
      || env.GITHUB_ACTOR !== owner || env.GITHUB_TRIGGERING_ACTOR !== owner
      || env.GITHUB_RUN_ATTEMPT !== '1' || !runIdFormat.test(env.GITHUB_RUN_ID ?? '')) fail('WRONG_REVIEWED_REF');
}

export function verifyPhase(env) {
  const phase = env.RELEASE_PHASE;
  if ((phase !== 'preview' && phase !== 'apply') || env.GITHUB_JOB !== phase) fail('WRONG_APPROVAL_STAGE');
  if (phase === 'apply' && (!runIdFormat.test(env.REVIEWED_PREVIEW_RUN_ID ?? '')
      || env.REVIEWED_PREVIEW_RUN_ID === env.GITHUB_RUN_ID)) fail('WRONG_APPROVAL_STAGE');
  return phase;
}

export function verifyOwnerApproval(records) {
  if (!Array.isArray(records)) fail('OWNER_APPROVAL_NOT_VERIFIED');
  const matching = records.filter(record => Array.isArray(record?.environments)
    && record.environments.some(element => element?.name === releaseEnvironment));
  if (matching.length !== 1 || matching[0].state !== 'approved'
    || matching[0].user?.login !== owner || String(matching[0].user?.id) !== ownerId) fail('OWNER_APPROVAL_NOT_VERIFIED');
}

export function verifyMain(status, sha) {
  if (status?.name !== 'main' || status?.protected !== true || status.commit?.sha !== sha) fail('REVIEWED_MAIN_MOVED');
}

export function verifyPreviewReceipt(run, jobs, approvals, id, sha, now = Date.now()) {
  const last = Date.parse(run?.updated_at ?? '');
  if (!runIdFormat.test(id) || String(run?.id) !== id || run.status !== 'completed' || run.conclusion !== 'success'
    || run.head_sha !== sha || run.head_branch !== 'main' || run.repository?.full_name !== repo
    || run.event !== 'workflow_dispatch' || run.run_attempt !== 1
    || ![workflowPath, workflowPath + '@main', workflowPath + '@refs/heads/main'].includes(run.path)
    || run.actor?.login !== owner || String(run.actor?.id) !== ownerId
    || run.triggering_actor?.login !== owner || String(run.triggering_actor?.id) !== ownerId
    || !Number.isFinite(last) || last > now || now - last > previewLifetimeMs) fail('PREVIEW_RECEIPT_NOT_VERIFIED');
  const items = jobs?.jobs;
  if (!Array.isArray(items) || items.length !== jobs.total_count || items.length > 2) fail('PREVIEW_RECEIPT_NOT_VERIFIED');
  const preview = items.filter(job => job?.name === 'preview');
  if (preview.length !== 1 || preview[0].status !== 'completed' || preview[0].conclusion !== 'success'
    || String(preview[0].run_id) !== id || preview[0].head_sha !== sha
    || !Array.isArray(preview[0].steps)
    || !preview[0].steps.some(step => step?.name === previewStep && step.status === 'completed' && step.conclusion === 'success')
    || items.some(job => job?.name !== 'preview' && !(job?.name === 'apply' && job.status === 'completed' && job.conclusion === 'skipped'))) fail('PREVIEW_RECEIPT_NOT_VERIFIED');
  verifyOwnerApproval(approvals);
}

async function githubRead(route, token) {
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}${route}`, {
      method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' },
      redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) fail('GITHUB_REVIEW_METADATA_UNAVAILABLE');
    return await response.json();
  } catch { fail('GITHUB_REVIEW_METADATA_UNAVAILABLE'); }
}

export function verifyLedger(rows) {
  if (!Array.isArray(rows)) fail('LEDGER_CHANGED');
  const versions = rows.map(row => row.version);
  if (versions.some(v => typeof v !== 'string' || !/^\d{14}$/.test(v))
      || versions.length !== expected.versionCount || new Set(versions).size !== expected.versionCount
      || sha256(versions.sort().join('\n')) !== expected.versionSetHash) fail('LEDGER_CHANGED');
  return new Set(versions);
}

export function verifyFiles(files, versions) {
  const local = files.map(name => knownMigration.exec(name)?.[1] ?? fail('MIGRATION_FILESET_MISMATCH'));
  const localSet = new Set(local);
  if (localSet.size !== files.length || [...versions].some(version => !localSet.has(version))) fail('MIGRATION_FILESET_MISMATCH');
  const pending = files.filter((_, i) => !versions.has(local[i]));
  if (pending.length !== 1 || pending[0] !== newFile) fail('MIGRATION_FILESET_MISMATCH');
}

export const previewArgs = workspace => ['db', 'push', '--linked', '--dry-run', '--skip-vault', '--workdir', workspace];

export const applyArgs = workspace => ['db', 'push', '--linked', '--skip-vault', '--yes', '--workdir', workspace];

export function verifyAfterLedger(rows) {
  if (!Array.isArray(rows) || rows.length !== expected.versionCount + 1) fail('AFTER_LEDGER_NOT_CONFIRMED');
  const fresh = rows.filter(row => row.version === '20261201000000');
  if (fresh.length !== 1 || fresh[0].name !== 'site_request_tracking_v1') fail('AFTER_LEDGER_NOT_CONFIRMED');
  verifyLedger(rows.filter(row => row.version !== '20261201000000'));
}

export function verifyPreview(text) {
  // Do not print native output; it may contain connection or history details.
  const pending = [...new Set([...text.matchAll(/\d{14}_[a-zA-Z0-9_-]+\.sql/g)].map(x => x[0]))];
  if (!/dry[ -]run/i.test(text) || !/would push these migrations/i.test(text)
    || pending.length !== 1 || pending[0] !== newFile) fail('CLI_SCOPE_MISMATCH');
}

async function readMetadata(route, token) {
  try {
    const response = await fetch(`https://api.supabase.com/v1/projects/${project}${route}`, {
      method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) fail('LEDGER_READ_FAILED');
    return await response.json();
  } catch { fail('LEDGER_READ_FAILED'); }
}

function runCli(args, timeout = 90000) {
  // Never echo the child process output, even on failure.
  const { RELEASE_GITHUB_TOKEN: _githubToken, ...cliEnv } = process.env;
  const command = spawnSync('supabase', args, {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    env: { ...cliEnv, SUPABASE_TELEMETRY_DISABLED: '1' },
    timeout, maxBuffer: 1024 * 1024,
  });
  return { ok: !command.error && command.status === 0, out: [command.stdout, command.stderr].filter(Boolean).join('\n') };
}

async function main() {
  verifyEvent(process.env);
  const phase = verifyPhase(process.env);
  if (execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== process.env.REVIEWED_SHA) fail('WRONG_CHECKOUT');
  const gitHubToken = process.env.RELEASE_GITHUB_TOKEN;
  if (!gitHubToken) fail('GITHUB_REVIEW_METADATA_UNAVAILABLE');
  const reviewed = process.env.REVIEWED_SHA;
  verifyMain(await githubRead('/branches/main', gitHubToken), reviewed);
  verifyOwnerApproval(await githubRead(`/actions/runs/${process.env.GITHUB_RUN_ID}/approvals`, gitHubToken));
  if (phase === 'apply') {
    const id = process.env.REVIEWED_PREVIEW_RUN_ID;
    const route = `/actions/runs/${id}`;
    const [run, jobs, approvals] = await Promise.all([
      githubRead(route, gitHubToken), githubRead(`${route}/jobs?filter=latest&per_page=20`, gitHubToken),
      githubRead(`${route}/approvals`, gitHubToken),
    ]);
    verifyPreviewReceipt(run, jobs, approvals, id, reviewed);
  }
  const cli = runCli(['--version'], 20000);
  if (!cli.ok || !/^2\.120\.0\b/m.test(cli.out)) fail('CLI_VERSION_MISMATCH');
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!token) fail('CI_CREDENTIAL_NOT_AVAILABLE');
  const target = await readMetadata('', token);
  if (target.ref !== project || target.name !== 'ProcureFlow_PROD' || target.status !== 'ACTIVE_HEALTHY') fail('INVALID_PRODUCTION_TARGET');
  const versions = verifyLedger(await readMetadata('/database/migrations', token));
  const prior = await readMetadata(`/database/migrations/${readRef}`, token);
  if (prior.version !== readRef || prior.name !== 'sydney_teams_dispatch_claims'
      || !Array.isArray(prior.statements) || prior.statements.length !== 1
      || typeof prior.statements[0] !== 'string' || sha256(prior.statements[0]) !== expected.missingHash) fail('CONFIDENTIAL_LEDGER_HASH_MISMATCH');

  const source = resolve('supabase', 'migrations');
  if (sha256(await readFile(join(source, old))) !== expected.oldHash) fail('EXPECTED_OLD_SOURCE_DIFFERS');
  if (sha256(await readFile(join(source, newFile))) !== expected.candidateHash) fail('EXPECTED_CANDIDATE_DIFFERS');
  const sourceFiles = (await readdir(source, { withFileTypes: true })).filter(f => f.name.endsWith('.sql'));
  if (sourceFiles.some(f => !f.isFile())) fail('MIGRATION_FILESET_MISMATCH');
  const candidateFiles = sourceFiles.map(f => f.name === old ? restoredOld : f.name);
  candidateFiles.push(restoredMissing);
  verifyFiles(candidateFiles, versions);

  const scratch = await mkdtemp(join(process.env.RUNNER_TEMP, 'pf-preview-'));
  try {
    const dest = join(scratch, 'supabase', 'migrations');
    await mkdir(dest, { recursive: true, mode: 0o700 });
    await copyFile(resolve('supabase', 'config.toml'), join(scratch, 'supabase', 'config.toml'));
    for (const entry of sourceFiles) {
      await copyFile(join(source, entry.name), join(dest, entry.name === old ? restoredOld : entry.name));
    }
    await writeFile(join(dest, restoredMissing), prior.statements[0], { mode: 0o600, flag: 'wx' });
    const linked = runCli(['link', '--project-ref', project, '--workdir', scratch]);
    if (!linked.ok || (await readFile(join(scratch, 'supabase', '.temp', 'project-ref'), 'utf8')).trim() !== project) fail('CLI_LINK_NOT_VERIFIED');
    const preview = runCli(previewArgs(scratch));
    if (!preview.ok) fail('CLI_PREVIEW_NOT_VERIFIED');
    verifyPreview(preview.out);
    console.log(`PROCFLOW_READ_ONLY_PREVIEW=PASS applied=${expected.versionCount} pending=${newFile}`);
    if (phase === 'preview') return;
    verifyMain(await githubRead('/branches/main', gitHubToken), reviewed);
    verifyLedger(await readMetadata('/database/migrations', token));
    // This job exists only in a separate explicit dispatch with recorded owner environment approval.
    // Stop after an uncertain apply response; a subsequent read-only receipt must determine state.
    const applied = runCli(applyArgs(scratch));
    if (!applied.ok) fail('APPLY_NOT_CONFIRMED');
    verifyAfterLedger(await readMetadata('/database/migrations', token));
    console.log(`PROCFLOW_DB_ONLY_APPLY=PASS migration=${newFile} reviewed_preview_run_id=${process.env.REVIEWED_PREVIEW_RUN_ID}`);
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`PROCFLOW_DB_ONLY_RELEASE=HOLD reason=${auditCodes.has(error.message) ? error.message : 'CHECK_NOT_COMPLETED'}`);
    process.exitCode = 1;
  });
}
