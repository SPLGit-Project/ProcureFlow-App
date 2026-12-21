#!/usr/bin/env node
/**
 * Production supervisor for Azure App Service (ProcureFlow-App-SPL) in self-host mode.
 * Launches co-located PostgREST v12 on 127.0.0.1:3001 (when PGRST_DB_URI is set)
 * alongside the Node.js BFF (server/index.mjs) on process.env.PORT (default 8080).
 */
import { spawn } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, existsSync } from 'node:fs';
import { createSelfHostServer } from './index.mjs';

const port = Number(process.env.PORT || 8080);
let pgrstBin = process.env.POSTGREST_BIN || '/home/site/wwwroot/bin/postgrest';
let pgrstProc = null;

if (process.env.PGRST_DB_URI && existsSync(pgrstBin)) {
  try {
    accessSync(pgrstBin, constants.X_OK);
  } catch {
    // Under Azure App Service WEBSITE_RUN_FROM_PACKAGE, /home/site/wwwroot is a read-only mount
    // that strips execute bits. Copy PostgREST to /tmp/postgrest with 0755 before spawning.
    const tmpBin = '/tmp/postgrest';
    copyFileSync(pgrstBin, tmpBin);
    chmodSync(tmpBin, 0o755);
    pgrstBin = tmpBin;
    console.log(`[start-selfhost] Copied PostgREST binary to ${tmpBin} (0755)`);
  }
  pgrstProc = spawn(pgrstBin, [], {
    stdio: 'inherit',
    env: {
      ...process.env,
      PGRST_SERVER_HOST: '127.0.0.1',
      PGRST_SERVER_PORT: process.env.PGRST_SERVER_PORT || '3001',
      PGRST_DB_SCHEMAS: process.env.PGRST_DB_SCHEMAS || 'public',
      PGRST_DB_ANON_ROLE: process.env.PGRST_DB_ANON_ROLE || 'procureflow_anon',
      PGRST_JWT_SECRET: process.env.POSTGREST_JWT_SECRET || process.env.PGRST_JWT_SECRET || '',
      PGRST_DB_POOL: process.env.PGRST_DB_POOL || '10',
      PGRST_DB_POOL_ACQUISITION_TIMEOUT: process.env.PGRST_DB_POOL_ACQUISITION_TIMEOUT || '10',
    },
  });
  pgrstProc.on('exit', (code, signal) => {
    console.error(`[start-selfhost] PostgREST exited (code=${code}, signal=${signal})`);
  });
} else {
  console.log('[start-selfhost] Running BFF without co-located PostgREST (using POSTGREST_URL)');
}

const server = createSelfHostServer();
server.listen(port, '0.0.0.0', () => {
  console.log(`[start-selfhost] ProcureFlow Self-Host BFF listening on port ${port}`);
});

function shutdown(sig) {
  console.log(`[start-selfhost] Received ${sig}, shutting down...`);
  server.sseHub.closeAll();
  server.close(() => {
    if (pgrstProc && !pgrstProc.killed) pgrstProc.kill('SIGTERM');
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
