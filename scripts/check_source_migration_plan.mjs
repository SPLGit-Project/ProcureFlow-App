import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const allowed = '20261218030000_atomic_supplier_source_review.sql';
/** Validate the structured output of the pinned Supabase CLI dry run. */
export function assertSourceMigrationPlan(raw, diagnostics) {
  let plan;
  try { plan = JSON.parse(raw); } catch { throw new Error('Migration preview did not return valid JSON'); }
  if (!plan || plan.dryRun !== true || typeof plan.upToDate !== 'boolean' ||
      !Array.isArray(plan.migrations) || !Array.isArray(plan.seeds) || !Array.isArray(plan.roles) ||
      /skipping migrations/i.test(diagnostics)) throw new Error('Migration preview is incomplete');
  if (plan.seeds.length || plan.roles.length || plan.migrations.length > 1 ||
      plan.migrations.some(file => file !== allowed) || plan.upToDate !== (plan.migrations.length === 0)) {
    throw new Error('Unexpected pending source-release migration, seed or role');
  }
  return plan.migrations;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [raw, diagnostics] = await Promise.all([readFile(process.argv[2], 'utf8'), readFile(process.argv[3], 'utf8')]);
    const pending = assertSourceMigrationPlan(raw, diagnostics);
    console.log(pending.length ? `Source migration approved: ${pending[0]}` : 'Source migration already applied');
  } catch (error) {
    console.error(`Source migration guard failed: ${error.message}`);
    process.exitCode = 1;
  }
}
