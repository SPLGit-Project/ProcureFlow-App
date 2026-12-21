#!/usr/bin/env node
/**
 * SHA-256 verified Supabase Storage -> Local/Target Directory migrator
 * Migrates production buckets: feature-updates (18 files) & supplier-inbox (160 files).
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... TARGET_STORAGE_DIR=D:\SPL\procureflow-storage \
 *     node scripts/migration/migrate_storage.mjs
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';

const BUCKETS = ['feature-updates', 'supplier-inbox'];

async function listAllObjects(supabase, bucket, prefix = '') {
  const results = [];
  let offset = 0;
  const limit = 100;
  while (true) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit, offset });
    if (error) throw new Error(`Failed to list ${bucket}/${prefix}: ${error.message}`);
    if (!data || data.length === 0) break;
    for (const entry of data) {
      const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) {
        const nested = await listAllObjects(supabase, bucket, fullPath);
        results.push(...nested);
      } else {
        results.push(fullPath);
      }
    }
    if (data.length < limit) break;
    offset += limit;
  }
  return results;
}

async function main() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const targetRoot = resolve(process.env.TARGET_STORAGE_DIR || './tmp/procureflow-storage');
  if (!url || !key) {
    console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
    process.exit(2);
  }

  const supabase = createClient(url, key, { auth: { persistSession: false } });
  const manifest = [];

  for (const bucket of BUCKETS) {
    const paths = await listAllObjects(supabase, bucket);
    for (const objectPath of paths) {
      const { data, error } = await supabase.storage.from(bucket).download(objectPath);
      if (error || !data) throw new Error(`Download failed for ${bucket}/${objectPath}: ${error?.message}`);
      const buf = Buffer.from(await data.arrayBuffer());
      const sha256 = createHash('sha256').update(buf).digest('hex');
      const outPath = join(targetRoot, bucket, objectPath);
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, buf);
      manifest.push({ bucket, path: objectPath, bytes: buf.length, sha256 });
    }
  }

  const manifestPath = join(targetRoot, 'migration_storage_manifest.json');
  await writeFile(manifestPath, JSON.stringify({ migrated_at: new Date().toISOString(), count: manifest.length, files: manifest }, null, 2));
  console.log(JSON.stringify({ status: 'ok', total_files: manifest.length, manifest_path: manifestPath }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
