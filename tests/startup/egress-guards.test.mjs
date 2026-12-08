import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (relPath) => readFile(new URL(`../../${relPath}`, import.meta.url), 'utf8');

test('Auth defers work outside the Supabase listener and skips an already hydrated account', async () => {
  const src = await read('context/AppContext.tsx');
  assert.match(src, /onAuthStateChange\(\(event, session\) => \{[\s\S]*?setTimeout\(\(\) => \{[\s\S]*?onAuthEvent\(event, session\)/);
  assert.match(src, /authenticatedSubjectRef\.current === subject/);
  assert.doesNotMatch(src, /onAuthStateChange\(async/);
  assert.doesNotMatch(src, /handleVisibilityChange/);
  assert.match(src, /if \(!force && inFlightReloadRef\.current\) \{\s*return inFlightReloadRef\.current;\s*\}/);
  assert.match(src, /canViewIngestionQueue \? safeFetch\(db\.getEmailIngestionQueue\(\), \[\], 'emailQueue'\)/);
});

test('POCreate and SupplierStockDirectory use silent reloadData(true) on mount', async () => {
  const poCreate = await read('components/POCreate.tsx');
  const stockDir = await read('components/SupplierStockDirectory.tsx');
  assert.match(poCreate, /reloadData\(true\)/);
  assert.match(stockDir, /reloadData\(true\)/);
});

test('Settings Mapping tab does not auto-drain EOM/Tracking rows or spin on emailIngestionQueue polling', async () => {
  const settings = await read('components/Settings.tsx');
  assert.match(settings, /autoDrainedQueueIdsRef\.current\.has\(item\.id\)/);
  assert.match(settings, /!combined\.includes\('eom'\) && !combined\.includes\('tracking'\)/);
  assert.match(settings, /useEffect\(\(\) => \{\s*if \(activeTab !== 'MAPPING' \|\| !hasPermission\('manage_items'\)\) return;[\s\S]*?if \(!document\.hidden\) \{\s*void refreshEmailQueueRef\.current\(\);\s*\}[\s\S]*?\}, \[activeTab\]\)/);
});

test('Queue polling intervals pause when browser tab is hidden', async () => {
  for (const file of [
    'components/ApprovalQueue.tsx',
    'components/MasterDataQueue.tsx',
    'components/PricingReviewQueue.tsx',
    'components/ProcurementQueue.tsx',
  ]) {
    const src = await read(file);
    assert.match(src, /if \(!document\.hidden\)/, `${file} must skip polling while document.hidden`);
  }
});
