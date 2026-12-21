# ProcureFlow Migration Plan: Supabase Cloud → SPL Self-Hosted (`ETL01` / `DB01` PostgreSQL 17)

> **Document Type:** End-to-End Developer Execution & Cutover Plan  
> **Source Platform:** Supabase Cloud — Project `ProcureFlow_PROD` (`yasosgkznoxamysutxfc`, Org `wayffwftqgmhaojqheoy`, Region `ap-northeast-1`, PostgreSQL `17.6`)  
> **Target Platform:** SPL Self-Hosted Data Platform — `SPL-BMD-DB01.spl.local` (`10.11.1.149`, PostgreSQL `17.11`) + `SPL-BMD-ETL01.spl.local` (`10.11.1.171`) + Staging `SPL-BMD-DEV01.spl.local` (`10.11.1.157`)  
> **Baseline Verified:** `2026-12-02` (live Supabase metadata audit + `spl-agent-plane v1.1` / `spl-self-host-platform @ 2e27cd4`)  
> **Security Classification:** Internal SPL Engineering Runbook — contains **zero** passwords, tokens, private keys, or customer PII.

---

## 1. Executive Summary & Live Source Audit Baseline

ProcureFlow is currently hosted as a React 19 + Vite SPA on **Azure App Service (`ProcureFlow-App-SPL`, `https://procureflow-app-spl.azurewebsites.net/`)** backed by **Supabase Cloud (`yasosgkznoxamysutxfc`)** for PostgreSQL, PostgREST, GoTrue Auth, Storage, Edge Functions, Realtime, and `pg_cron`.

A live metadata audit against `ProcureFlow_PROD` on `2026-12-02` confirmed the exact scope to migrate:

| Layer | Live Production Footprint (`yasosgkznoxamysutxfc`) | Target Self-Hosted Equivalent | Migration Complexity |
| :--- | :--- | :--- | :--- |
| **Database Engine** | PostgreSQL `17.6`, **`91 MB`** total size | **`DB01`** PostgreSQL `17.11` (`D:` has `247.23 GB` free), dedicated DB **`procureflow`** | Low (same PG 17 major version) |
| **Schema Objects** | `69` tables, `3` views (`approved_items`, `v_current_item_prices`, `v_future_price_changes`), `33` triggers, `108` migration files | Restored verbatim into `procureflow` DB on `DEV01` → `DB01` | Low |
| **Functions & RPCs** | `64` user-defined functions (`35` `SECURITY DEFINER`, `18` referencing `auth.*`, **`0`** referencing `pg_net`/`vault`); `22` RPCs called by frontend | Preserved verbatim via native `auth.*` GUC compatibility shim (`auth.uid()`, `auth.email()`, `auth.role()`, `auth.jwt()`) | Low–Medium |
| **Row-Level Security** | `165` RLS policies across `69` tables (`30` reference `auth.*`); **`0`** FKs to `auth.users` | Preserved verbatim via PostgREST + `auth.*` shim & least-privilege DB roles | Low |
| **Extensions** | Standard: `btree_gist`, `pg_trgm`, `pgcrypto`, `uuid-ossp`, `pg_stat_statements`, `plpgsql`<br/>Supabase-only: `pg_cron`, `pg_net`, `supabase_vault` | Install standard contrib extensions on `DB01`; **retire** `pg_cron`, `pg_net`, `supabase_vault` | Low |
| **Authentication** | `39` `auth.users` — **`38` Microsoft Entra ID (`azure`)** identities (`100%` Entra SSO; zero password-only users) | Direct **Microsoft Entra ID OIDC/OAuth2** in Node BFF (`server/index.mjs`), minting short-lived internal PostgREST JWTs | Medium |
| **REST / Data API** | `~300+` `.from()` queries across `69` tables + `22` `.rpc()` calls using `@supabase/supabase-js` | **PostgREST v12** behind Node BFF (`/rest/v1/*`) — preserves all `.from()` / `.rpc()` calls with zero query rewrite | Low–Medium |
| **Edge Functions** | `16` deployed (`10` active prod, `1` legacy `azure-db-proxy`, `5` diagnostic functions) | `10` active functions ported to Node BFF `/api/functions/*` & `ETL01` workers; `6` legacy/diagnostic functions retired | Medium |
| **Object Storage** | `2` prod buckets (`55 MB` total, `178` files): `feature-updates` (`18` files, `41 MB`), `supplier-inbox` (`160` files, `14 MB`) + `1` smoke bucket | **Azure Blob Storage** (private containers) or `ETL01` `D:\SPL\procureflow-storage\`, served via `/api/storage/:bucket/*` | Low |
| **Realtime** | `1` file (`services/realtimeNotificationService.ts`) listening to `postgres_changes` on `user_notifications` | PostgreSQL `LISTEN/NOTIFY` trigger → Node BFF **Server-Sent Events (SSE)** `/api/realtime/notifications` | Low |
| **Scheduled Jobs** | `5` `pg_cron` jobs + `2` GitHub Actions cron workflows | **`ETL01` Windows Scheduled Tasks / Dagster** (`SPLDataOpsDagsterDaemon`) using LocalMachine DPAPI secrets | Low |

---

## 2. Accessing the SPL Self-Hosted Environment (`spl-agent-plane v1`)

Every developer and AI agent working on `DEV01`, `ETL01`, or `DB01` **must** follow the governance and access controls defined in `SPL_AGENT_CONTROL_PLANE_GUIDE.md` and `spl-self-host-platform`.

### 2.1 Mandatory Read-First Contract Files
Never hardcode IPs, ports, or credentials in code or scripts. Always resolve coordinates from `C:\Users\Aaron.bell\Documents\GitHub\spl-self-host-platform\`:
1. `STATE.md` — live host, DB, and pipeline state.
2. `contracts/environment.json` — canonical host FQDNs, IPs, PG paths, ports.
3. `contracts/data_sources.json` — non-secret source registry & secret custody pointers.
4. `contracts/agent_capabilities.json` — 3-tier governance rules, authorized principals, and JEA allowlists.
5. `contracts/open_decisions.json` — active platform gates (`OPS-01`, `SEC-02`, `DATA-01`–`DATA-05`, `GOV-01`).

### 2.2 Canonical Host & Network Coordinates

| Host | FQDN | IP | Role | PostgreSQL Paths & Services |
| :--- | :--- | :--- | :--- | :--- |
| **`DB01`** | `SPL-BMD-DB01.spl.local` | `10.11.1.149` | Production PostgreSQL `17.11` (`:5432`) | Bin: `D:\SPL\tools\PostgreSQL-17.11-5-signed\bin`<br/>Data: `D:\SPL\data\postgresql17`<br/>Existing DBs: `spl_selfhost` (`22.99 GB`), `dagster_ops`, `platform_phase1_pilot` |
| **`ETL01`** | `SPL-BMD-ETL01.spl.local` | `10.11.1.171` | Ingestion, DataOps, Scheduled Jobs, Portal Host | Release Dir: `D:\SPL\pipeline\releases`<br/>Secrets (DPAPI): `C:\ProgramData\SPL\PlatformOps\secrets\`<br/>Services: `SPLDataOpsDagsterDaemon`, `SPLDataOpsDagsterWeb`, `SPLDataOpsGateway`, `SPLDataOpsAuth`, `SPLDataOpsBackup`, `SPL-MySPL-Portal-Service` |
| **`DEV01`** | `SPL-BMD-DEV01.spl.local` | `10.11.1.157` | Staging PostgreSQL `17` (`:5432`) | Data: `D:\SPL\test-data\postgresql17`<br/>Existing DB: `platform_phase1_dev` |
| **`LP-MEL-0113`** | Corporate Laptop | SPL VPN (`10.9.x.x`) | Attended Developer/Agent Launch Host | Requires active SPL VPN + `SPL.LOCAL` Kerberos TGT (`klist`) |

### 2.3 First-Time Launch Host Bootstrap & TLS Verification
All remote PostgreSQL connections to `DB01` require **`sslmode=verify-full`** pinned to SPL's internal CA certificate (`C:\ProgramData\SPL\PlatformOps\certs\db01-ca.crt`, SHA-256 `385EC147D2858E127937D48ED05CFBACF84DBC04A531A066EFA9C65084B125F1`, expires `2031-10-26`). OpenSSL `libpq` on Windows does not auto-read `CurrentUser\Root`, so **always** pass `sslrootcert=C:\ProgramData\SPL\PlatformOps\certs\db01-ca.crt`.

```powershell
# Run once from spl-self-host-platform on LP-MEL-0113, DEV01, ETL01, or DB01
Set-Location C:\Users\Aaron.bell\Documents\GitHub\spl-self-host-platform
powershell -ExecutionPolicy Bypass -File .\ops\Bootstrap-AgentHost.ps1 -InstallCaFromEtl01

# Verify Kerberos identity, CA SHA-256, and canonical targets
.\ops\spl-ctl.ps1 doctor

# Verify Tier-0 read-only DB01 connectivity (auto-selects aaron.bell or agent_ro)
.\ops\spl-ctl.ps1 db-check session
```

### 2.4 Identities, Constrained JEA & Three-Tier Approval Gates

| Tier | Scope | Identity / Endpoint | Gate / Approval Requirement |
| :--- | :--- | :--- | :--- |
| **Tier 0 (Read-Only)** | Diagnostics, `spl-ctl`, `db-check`, JEA `Get-*` | `SPL\aaron.bell` (`aaron.bell` on DB01) or `SPL\abell.admin` (`agent_ro` on DB01) — both enforce `default_transaction_read_only = on` & `statement_timeout = '15s'` | None (autonomous) |
| **Tier 1 (Staging & Ops)** | `DEV01` staging DDL (`Submit-Dev01Release`), `ETL01` allowlisted job runs (`Invoke-SplApprovedJob`), DataOps service restarts | Kerberos JEA:<br/>`SPL-BMD-DEV01.spl.local` → `SPL.Dev01Release.Submit`<br/>`SPL-BMD-ETL01.spl.local` → `SPL.Etl01Ops.Constrained`<br/>`SPL-BMD-DB01.spl.local` → `SPL.Db01Diag.Constrained` | Owner `approval_ref` (`^OWNER-[A-Z0-9-]{6,64}$`) + SHA-256 manifest |
| **Tier 2 (Production `DB01` DDL/Writes)** | Creating `procureflow` DB, roles, `pg_hba.conf` updates, production schema/data load | Human `SPL\abell.admin` via **`ops/Invoke-DbOwnerRelease.ps1 -Mode apply\|rollback`** → loopback `postgres@127.0.0.1` (`map=spl_admin`; `postgres` is **never** exposed over LAN/VPN) | 1. Owner sign-off in `contracts/open_decisions.json`<br/>2. **`OPS-01` hard gate:** verified encrypted off-host backup + isolated restore drill<br/>3. Dual local + remote SHA-256 manifest verification |

> **Hard Security & Platform Rules:**
> - **Never** run cross-host agent commands as `NT AUTHORITY\SYSTEM` (rejected by JEA and `DB01`).
> - **Never** bind unattended scheduled tasks or services on `ETL01` to human AD accounts (`SPL\aaron.bell` / `SPL\abell.admin`) — password rotation will break overnight jobs. Use `SYSTEM` / dedicated service accounts with **LocalMachine DPAPI** (`C:\ProgramData\SPL\PlatformOps\secrets\`) backed by Azure Key Vault **`myspl-finance-kv`** (subscription `AZPCM28578001-M-SPL`).
> - **Windows PostgreSQL Config Gotchas:**
>   1. **UTF-8 without BOM only:** Never use PowerShell 5.1 `Set-Content -Encoding UTF8` on `pg_hba.conf` or `pg_ident.conf` (writes a BOM `0xEF 0xBB 0xBF` that crashes PostgreSQL reload). Always write via `[System.IO.File]::WriteAllLines($path, $lines, (New-Object System.Text.UTF8Encoding($false)))`.
>   2. **`pg_ident.conf` regex syntax:** Leading `/` only — **never** include a trailing `/` (e.g., `/^...$`, never `/^...$/`). Always verify with `SELECT * FROM pg_hba_file_rules WHERE error IS NOT NULL;` and `SELECT * FROM pg_ident_file_mappings WHERE error IS NOT NULL;`.
> - **Mandatory `spl-self-host-platform` PR Gate:** After any contract/tool/doc edit in `spl-self-host-platform`, all 4 checks must pass:
>   ```powershell
>   python tools/sync_readme.py --write
>   python tools/sync_readme.py --check
>   python -m unittest discover -s tests/static -v
>   python tools/verify_evidence.py
>   ```

---

## 3. Target Architecture & Key Design Decisions

### 3.1 Architecture Overview

Keep the public-facing web app on **Azure App Service (`ProcureFlow-App-SPL`)** so `https://procureflow-app-spl.azurewebsites.net/`, Microsoft Entra redirect URIs, Teams Approval Bot callbacks, and Power Automate HTTP webhooks remain publicly reachable over HTTPS without exposing any inbound firewall ports on `ETL01` or `DB01`. Connect `ProcureFlow-App-SPL` to `DB01:5432` via SPL's **existing production Azure Relay Hybrid Connection (`myspl-relay / spl-bmd-db01-5432`)** — the exact pattern already proven in production for `myspl-finance-portal`, `linenhub-customer-portal`, and `linenhub-admin-portal`.

```mermaid
flowchart TB
    subgraph Users["SPL Staff, Teams Bot & Power Automate"]
        Browser["Web Browser\nhttps://procureflow-app-spl.azurewebsites.net"]
        Teams["Microsoft Teams Approval Bot\n& Power Automate 1:1 Flow"]
        Entra["Microsoft Entra ID\n(OIDC / OAuth2 + Graph API)"]
    end

    subgraph Azure["Azure App Service: ProcureFlow-App-SPL (Node 20 Linux)"]
        BFF["Node.js BFF (server/index.mjs)\n- Serves React SPA (dist/)\n- /api/auth/* (Entra OIDC -> HttpOnly Session + Internal JWT)\n- /api/functions/* (10 Ported Edge Functions + Teams Webhook)\n- /api/storage/* (Private Blob / Storage Proxy)\n- /api/realtime/notifications (SSE <- PG LISTEN/NOTIFY)\n- /rest/v1/* (Auth-Gated Reverse Proxy)"]
        PGRST["Co-located PostgREST v12\n(127.0.0.1:3001)\nVerifies Internal JWT -> SET LOCAL role & request.jwt.claim.*"]
        Blob["Azure Blob Storage (Private)\nsupplier-inbox · feature-updates"]
        KV["Azure Key Vault\nmyspl-finance-kv"]
        BFF -->|Internal HS256 JWT| PGRST
        BFF --> Blob
        BFF -.->|App Settings / Managed Identity| KV
    end

    subgraph Relay["Azure Relay Hybrid Connection (Existing Production Pattern)"]
        HC["myspl-relay / spl-bmd-db01-5432\nTLSv1.3 verify-full (db01-ca.crt)"]
    end

    subgraph SPL["SPL On-Premises Self-Hosted Network (10.11.1.0/24)"]
        DB01["SPL-BMD-DB01.spl.local (10.11.1.149:5432)\nPostgreSQL 17.11\n- DB: procureflow (69 tables, 64 fns, 165 RLS, auth.* shim)\n- DB: spl_selfhost (untouched; RO views for future Smart Buying)"]
        ETL01["SPL-BMD-ETL01.spl.local (10.11.1.171)\n- 7 Scheduled Jobs (Dagster / Task Scheduler)\n- LocalMachine DPAPI Secrets\n- SPLDataOpsBackup (OPS-01 Off-Host Encrypted Backup)"]
    end

    Browser -->|HTTPS| BFF
    Browser <-->|Entra SSO| Entra
    Teams -->|HTTPS Webhook| BFF
    BFF -->|Graph Email / Directory| Entra
    PGRST -->|TLSv1.3 verify-full| HC
    BFF -->|PG Pool + LISTEN/NOTIFY| HC
    HC --> DB01
    ETL01 -->|TLSv1.3 verify-full\nprocureflow_etl_worker| DB01
```

### 3.2 Key Architectural Decisions

1. **Dedicated Database `procureflow` on `DB01` (Not a Schema in `spl_selfhost`):**
   - `DB01` already isolates workloads by database (`spl_selfhost`, `dagster_ops`, `platform_phase1_pilot`).
   - ProcureFlow's 108 migrations, 69 tables, 64 functions, and 165 RLS policies assume `public.*` and `auth.*`. A dedicated `procureflow` database eliminates schema name collisions with `spl_selfhost`, isolates connection pools and RLS roles, and keeps `pg_dump` / restore drills fast (`~91 MB`).
   - Staging mirrors this as **`procureflow_dev`** on **`DEV01`** (`SPL-BMD-DEV01.spl.local:5432`).
2. **PostgREST v12 + Native `auth.*` Compatibility Shim (Zero-Rewrite Phase 1 Cutover):**
   - ProcureFlow's frontend executes **300+ `.from()` queries** (including nested PostgREST embeds like `po_requests(*, po_lines(*), suppliers(*))`) and **22 `.rpc()` calls**.
   - Running **PostgREST v12** on loopback `127.0.0.1:3001` behind `server/index.mjs` (or alternatively as a Windows Service on `ETL01:3000` via a second Hybrid Connection `myspl-relay / spl-bmd-etl01-3000`) lets us preserve **100% of existing PostgREST queries, all 165 RLS policies, and all 64 SQL functions** without rewriting 69 CRUD endpoints.
   - `server/index.mjs` is the **only** caller allowed to hit PostgREST; it validates the user's Entra session cookie/token, resolves `public.users.id`, and mints a short-lived (60-second) HS256 JWT passed to PostgREST.
3. **Storage Target (Recommended: Azure Blob Storage Private Containers):**
   - Total storage is only **`55 MB`** (`178` files across `supplier-inbox` and `feature-updates`).
   - Using private **Azure Blob Storage** containers (in the existing SPL Azure resource group, accessed by `ProcureFlow-App-SPL` via Managed Identity / Key Vault and by `ETL01` ingestion tasks over HTTPS) avoids adding an extra file-sync hop between Azure App Service and `ETL01` (`D:\SPL\procureflow-storage\`). *(If strict on-prem file residency is preferred, `ETL01` local disk `D:\SPL\procureflow-storage\` can be exposed to the BFF via an internal API over Relay.)*
4. **Retiring `azure-db-proxy` & 5 Orphan Diagnostic Functions:**
   - Azure SQL is **100% decommissioned** (`0` servers as of `2026-11-18`). `azure-db-proxy` (`services/azureDbService.ts`) should be retired during migration; Smart Buying (`SHORT_SUPPLY`, `STAR_METRICS`) can subsequently query `DB01` `spl_selfhost` directly once `DATA-01` (STAR Turnaround) is unblocked.

---

## 4. Phase-by-Phase Developer Migration Runbook

### Phase 0 — Governance Gates, Contracts & Target Database Provisioning

#### 0.1 Confirm Hard Gates Before Touching Production `DB01`
- [ ] **`OPS-01` Verified:** Confirm off-host encrypted backup & isolated restore drill receipt is complete in `spl-self-host-platform/contracts/open_decisions.json` before any Tier-2 `DB01` write.
- [ ] **Owner Decision Entry:** Add a `PROCUREFLOW-MIG-01` entry to `contracts/open_decisions.json` with owner approval (`approval_ref` matching `^OWNER-[A-Z0-9-]{6,64}$`).
- [ ] **Update `contracts/environment.json`:** Add `"procureflow_db": "procureflow"` to `DB01` (`allowed_target_dbs`) and `"procureflow_dev"` to `DEV01`, then pass all 4 mandatory repo checks (`sync_readme.py --write/--check`, `tests/static`, `verify_evidence.py`).

#### 0.2 Provision Least-Privilege PostgreSQL Roles & Database (`DEV01` First, Then `DB01`)
Package the SQL below into a hash-verified release manifest (`apply.sql` + `rollback.sql`) and execute:
- On **`DEV01`**: via `SPL.Dev01Release.Submit` JEA (`Submit-Dev01Release`).
- On **`DB01`**: via `ops/Invoke-DbOwnerRelease.ps1 -Mode apply` (human `SPL\abell.admin` → loopback `postgres@127.0.0.1`).

```sql
-- 01_provision_roles_and_db.sql (run as postgres on loopback 127.0.0.1)
-- Passwords MUST be injected from Azure Key Vault (myspl-finance-kv) / DPAPI — never committed to git.

-- 1. NOLOGIN privilege roles (PostgREST & RLS targets)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_anon') THEN
    CREATE ROLE procureflow_anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_authenticated') THEN
    CREATE ROLE procureflow_authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'procureflow_service_role') THEN
    CREATE ROLE procureflow_service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
END $$;

-- 2. LOGIN operational roles (SCRAM-SHA-256)
CREATE ROLE procureflow_owner          LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '<FROM_KV>';
CREATE ROLE procureflow_authenticator  LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '<FROM_KV>';
CREATE ROLE procureflow_etl_worker     LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '<FROM_KV>';
CREATE ROLE procureflow_ro             LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '<FROM_KV>';

-- 3. PostgREST role switching grants
GRANT procureflow_anon          TO procureflow_authenticator;
GRANT procureflow_authenticated TO procureflow_authenticator;
GRANT procureflow_service_role  TO procureflow_authenticator;
GRANT procureflow_service_role  TO procureflow_etl_worker;

-- 4. Role-level safety guardrails
ALTER ROLE procureflow_ro SET default_transaction_read_only = on;
ALTER ROLE procureflow_ro SET statement_timeout = '15s';
ALTER ROLE procureflow_authenticator SET statement_timeout = '30s';
ALTER ROLE procureflow_etl_worker SET statement_timeout = '120s';

-- 5. Create dedicated database (run outside transaction block)
CREATE DATABASE procureflow
  OWNER = procureflow_owner
  ENCODING = 'UTF8'
  LC_COLLATE = 'C'
  LC_CTYPE = 'C'
  TEMPLATE = template0;

REVOKE ALL ON DATABASE procureflow FROM PUBLIC;
GRANT CONNECT ON DATABASE procureflow TO procureflow_owner, procureflow_authenticator, procureflow_etl_worker, procureflow_ro, aaron_bell_or_agent_ro_if_needed;
```

*(Note: Also grant `CONNECT` and read-only `USAGE`/`SELECT` on `procureflow` to `aaron.bell` and `agent_ro` if Tier-0 `spl-ctl db-check` diagnostics will inspect `procureflow`.)*

#### 0.3 Update `DB01` `pg_hba.conf` (UTF-8 Without BOM!)
Add explicit `hostssl` SCRAM-SHA-256 entries for `procureflow` restricted to `ETL01` (`10.11.1.171/32` — also the Relay Hybrid Connection Manager egress host if HCM runs on `ETL01` or `DB01` loopback) and `DEV01` (`10.11.1.157/32` for staging), keeping `0.0.0.0/0` `reject` intact:

```text
# ProcureFlow dedicated database — strict TLSv1.3 SCRAM-SHA-256
hostssl procureflow  procureflow_authenticator  10.11.1.171/32  scram-sha-256
hostssl procureflow  procureflow_authenticator  127.0.0.1/32    scram-sha-256
hostssl procureflow  procureflow_etl_worker     10.11.1.171/32  scram-sha-256
hostssl procureflow  procureflow_ro             10.11.0.0/16    scram-sha-256
hostssl procureflow  procureflow_ro             10.9.0.0/16     scram-sha-256
```

Write using UTF-8 **no BOM** and verify zero parse errors:
```powershell
[System.IO.File]::WriteAllLines($hbaPath, $lines, (New-Object System.Text.UTF8Encoding($false)))
# Then via psql on loopback:
# SELECT pg_reload_conf();
# SELECT count(*) AS hba_errors FROM pg_hba_file_rules WHERE error IS NOT NULL;
```

#### 0.4 Secret Custody (`myspl-finance-kv` + `ETL01` LocalMachine DPAPI)
Store all new secrets in Azure Key Vault **`myspl-finance-kv`** and seal ETL01 runtime secrets under `C:\ProgramData\SPL\PlatformOps\secrets\procureflow\`:

| Secret Name (`myspl-finance-kv`) | Consumer | Notes |
| :--- | :--- | :--- |
| `procureflow-db-authenticator-password` | `ProcureFlow-App-SPL` (PostgREST + BFF) | SCRAM password for `procureflow_authenticator` |
| `procureflow-db-etl-password` | `ETL01` DPAPI (`procureflow_etl.dpapi.json`) | SCRAM password for `procureflow_etl_worker` |
| `procureflow-postgrest-jwt-secret` | `ProcureFlow-App-SPL` (BFF + PostgREST) | 64-byte random HS256 secret (never exposed to browser) |
| `procureflow-session-signing-secret` | `ProcureFlow-App-SPL` (BFF) | Signs HttpOnly Entra session cookie |
| `procureflow-entra-client-id` / `-secret` / `-tenant-id` | `ProcureFlow-App-SPL` & `ETL01` | Entra OIDC login + Graph email/directory sync |
| `procureflow-teams-bot-app-id` / `-password` | `ProcureFlow-App-SPL` | Teams Approval Bot & webhook verification |
| `procureflow-storage-connection` | `ProcureFlow-App-SPL` & `ETL01` | Azure Blob Storage (`supplier-inbox`, `feature-updates`) |

---

### Phase 1 — Schema, Extensions & `auth.*` Compatibility Shim

#### 1.1 Install Required Standard Extensions & Create `auth` Shim in `procureflow`
Execute as `postgres` inside `procureflow` **before** importing the schema dump:

```sql
-- 02_extensions_and_auth_shim.sql (inside database: procureflow)
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth;

-- Standard PostgreSQL 17 contrib extensions (all ship with PostgreSQL 17.11 on DB01)
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm    WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pgcrypto   WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- Ensure public & extensions are on search_path so gen_random_uuid() / uuid_generate_v4() resolve
ALTER DATABASE procureflow SET search_path TO public, extensions;

-- Supabase role name compatibility aliases (for RLS policies written with TO authenticated / anon / service_role)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
END $$;

GRANT authenticated TO procureflow_authenticated;
GRANT anon          TO procureflow_anon;
GRANT service_role  TO procureflow_service_role;

-- Native auth.* compatibility shim backed by PostgREST / BFF transaction-local GUCs
-- PostgREST v12 automatically sets request.jwt.claims (JSON) per transaction.
CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claims', true), ''),
    '{}'
  )::jsonb;
$$;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.sub', true), ''),
    NULLIF(auth.jwt() ->> 'sub', '')
  )::uuid;
$$;

CREATE OR REPLACE FUNCTION auth.email()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.email', true), ''),
    NULLIF(auth.jwt() ->> 'email', '')
  );
$$;

CREATE OR REPLACE FUNCTION auth.role()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    NULLIF(auth.jwt() ->> 'role', ''),
    current_user
  );
$$;

GRANT USAGE ON SCHEMA auth TO public;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA auth TO public;
```

> **Why this works cleanly:** All **165 RLS policies** (including the 30 referencing `auth.uid()`/`auth.jwt()`/`auth.role()`) and all **18 `auth.*`-coupled functions** execute natively on PostgreSQL 17.11 without rewriting business logic!

#### 1.2 Audit & Patch the 18 `auth.*`-Coupled Functions
Live inspection identified **18 user-defined functions** in `public` that reference `auth.*`:
- `accept_invite`, `admin_update_delivery_line_qty`, `capture_system_audit`, `delete_delivery`, `delete_item_request_and_cascade`, `delete_po_and_cascade`, `execute_pricing_schedule`, `expire_stale_reservations`, `get_site_request_tracking_v1`, `get_user_permissions`, `get_user_role`, `is_admin`, `link_user_identity`, `search_directory`, `snapshot_item_request_revision`, `submit_draft_po`, `update_pending_po_request`.

**Developer Action Required:**
1. After schema import on `DEV01`, run this verification query to detect any function body referencing `auth.users` directly (as opposed to `auth.uid()` / `auth.jwt()` / `auth.email()`):
   ```sql
   SELECT p.proname
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND pg_get_functiondef(p.oid) ~* 'auth\.users';
   ```
2. For any function referencing `auth.users` (most notably `link_user_identity` and `accept_invite`), refactor it to resolve identity from `public.users` + `auth.uid()` / `auth.email()` (since `public.users.id` is now the canonical UUID and there are `0` FKs to `auth.users`).
3. Verify all `35` `SECURITY DEFINER` functions have `SET search_path = public, auth, extensions` and are owned by `procureflow_owner` (not `postgres` or `supabase_admin`).

#### 1.3 Export Clean `public` Schema from Supabase & Restore to `DEV01` → `DB01`
Use PostgreSQL 17's `pg_dump` (`D:\SPL\tools\PostgreSQL-17.11-5-signed\bin\pg_dump.exe`) against the Supabase direct connection (`db.yasosgkznoxamysutxfc.supabase.co:5432`):

```powershell
$pgBin = "D:\SPL\tools\PostgreSQL-17.11-5-signed\bin"

# 1. Dump public schema ONLY (excludes Supabase internal auth/storage/realtime/vault/cron schemas)
& "$pgBin\pg_dump.exe" `
  --host="db.yasosgkznoxamysutxfc.supabase.co" `
  --port=5432 `
  --username="postgres" `
  --dbname="postgres" `
  --schema=public `
  --schema-only `
  --no-owner `
  --no-privileges `
  --file="procureflow_schema_raw.sql"

# 2. Sanitize any Supabase-specific grants/extensions/publications (automated script):
#    - Strip CREATE EXTENSION pg_cron / pg_net / supabase_vault
#    - Strip ALTER PUBLICATION supabase_realtime ...
#    - Strip GRANT ... TO supabase_admin / supabase_auth_admin / dashboard_user
python scripts/migration/sanitize_supabase_schema.py procureflow_schema_raw.sql procureflow_schema_clean.sql

# 3. Apply clean schema to DEV01 (procureflow_dev) first, verify zero errors
& "$pgBin\psql.exe" "host=SPL-BMD-DEV01.spl.local port=5432 dbname=procureflow_dev user=procureflow_owner sslmode=verify-full sslrootcert=C:\ProgramData\SPL\PlatformOps\certs\db01-ca.crt" `
  -v ON_ERROR_STOP=1 -f procureflow_schema_clean.sql
```

#### 1.4 Apply Post-Schema Role Grants
```sql
-- 03_schema_grants.sql (inside procureflow)
GRANT USAGE ON SCHEMA public TO procureflow_anon, procureflow_authenticated, procureflow_service_role, procureflow_ro;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO procureflow_authenticated, procureflow_service_role;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO procureflow_anon, procureflow_ro;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO procureflow_authenticated, procureflow_service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO procureflow_authenticated, procureflow_service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE procureflow_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO procureflow_authenticated, procureflow_service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE procureflow_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO procureflow_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE procureflow_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO procureflow_authenticated, procureflow_service_role;
```

---

### Phase 2 — Data Migration & Automated Parity Verification

#### 2.1 Data Export & Import (`~91 MB`, < 15 seconds)
```powershell
$pgBin = "D:\SPL\tools\PostgreSQL-17.11-5-signed\bin"

# 1. Dump public data in custom format (preserves exact public.users.id UUIDs & all 69 tables)
& "$pgBin\pg_dump.exe" `
  --host="db.yasosgkznoxamysutxfc.supabase.co" `
  --port=5432 `
  --username="postgres" `
  --dbname="postgres" `
  --schema=public `
  --data-only `
  --disable-triggers `
  --format=custom `
  --file="procureflow_data.dump"

# 2. Restore into target DB (DEV01 for rehearsal, DB01 for cutover)
& "$pgBin\pg_restore.exe" `
  --dbname="host=SPL-BMD-DB01.spl.local port=5432 dbname=procureflow user=procureflow_owner sslmode=verify-full sslrootcert=C:\ProgramData\SPL\PlatformOps\certs\db01-ca.crt" `
  --data-only `
  --disable-triggers `
  --no-owner `
  --no-privileges `
  --exit-on-error `
  procureflow_data.dump
```

#### 2.2 Sequence Reset & Table Parity Verification
Run immediately after `pg_restore`:

```sql
-- Reset every serial/identity sequence to MAX(id) + 1
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT seq_ns.nspname AS seq_schema, seq.relname AS seq_name,
           tbl_ns.nspname AS tbl_schema, tbl.relname AS tbl_name, col.attname AS col_name
    FROM pg_class seq
    JOIN pg_namespace seq_ns ON seq_ns.oid = seq.relnamespace
    JOIN pg_depend d ON d.objid = seq.oid AND d.deptype = 'a'
    JOIN pg_class tbl ON tbl.oid = d.refobjid
    JOIN pg_namespace tbl_ns ON tbl_ns.oid = tbl.relnamespace
    JOIN pg_attribute col ON col.attrelid = tbl.oid AND col.attnum = d.refobjsubid
    WHERE seq.relkind = 'S' AND tbl_ns.nspname = 'public'
  LOOP
    EXECUTE format(
      'SELECT setval(%L, COALESCE((SELECT MAX(%I) FROM %I.%I), 1), true)',
      r.seq_schema || '.' || r.seq_name, r.col_name, r.tbl_schema, r.tbl_name
    );
  END LOOP;
END $$;

ANALYZE;
```

**Parity Gate (must be `0` mismatches before cutover):**
Run a Python verification script (`scripts/migration/verify_db_parity.py`) that compares exact `COUNT(*)` across all `69` `public` tables plus `SUM(total_amount)` on `po_requests` and `COUNT(*)` by `status` on `po_requests`, `po_approvals`, `deliveries`, `stock_snapshots`, `users`, and `site_approval_workflows` between Supabase and `DB01`. Every count must match `+0`!

---

### Phase 3 — Authentication Cutover (Supabase GoTrue → Direct Microsoft Entra ID OIDC)

Because **`38` of `39` live users authenticate via Microsoft Entra ID (`provider = 'azure'`)**, replacing Supabase Auth is clean and removes GoTrue completely.

#### 3.1 Entra ID App Registration Update
In the existing ProcureFlow Entra App Registration (tenant `AZURE_TENANT_ID`):
1. Add Web Redirect URI: `https://procureflow-app-spl.azurewebsites.net/api/auth/callback` (and `https://localhost:5173/api/auth/callback` for local dev).
2. Ensure API permissions include delegated `openid`, `profile`, `email`, `User.Read` (for user login) and existing application permissions for Graph email/directory sync.
3. Store `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, and `AZURE_TENANT_ID` in `myspl-finance-kv` and reference them in `ProcureFlow-App-SPL` App Settings.

#### 3.2 Node BFF Auth Endpoints (`server/auth.mjs`)
Upgrade `scripts/serve-production.mjs` into a modular Express/Fastify (or native Node HTTP) server (`server/index.mjs`) implementing:
- `GET /api/auth/login` — Generates PKCE `code_verifier` + `state` + `nonce` in an HttpOnly `SameSite=Lax; Secure` cookie and redirects to `https://login.microsoftonline.com/{TENANT_ID}/oauth2/v2.0/authorize`.
- `GET /api/auth/callback` — Exchanges authorization code for Entra ID token, validates signature against Entra JWKS (`https://login.microsoftonline.com/{TENANT_ID}/discovery/v2.0/keys`), extracts `oid`, `preferred_username`/`email`, and `name`:
  1. Looks up `public.users` by case-insensitive `LOWER(email) = LOWER($1)` (using `procureflow_authenticator` with `SET LOCAL ROLE procureflow_service_role`).
  2. If user is `PENDING_APPROVAL` or invited (`invites` table), preserves exact existing onboarding/invite-acceptance behavior (`accept_invite`).
  3. Sets a signed, HttpOnly, `Secure`, `SameSite=Lax` session cookie (`pf_session`) containing `{ userId, email, oid, name, exp }`.
  4. Redirects to `/` (or original `returnTo` path such as `/requests/<id>` from Teams cards!).
- `GET /api/auth/session` — Returns `{ user, session }` from validated `pf_session` cookie (or `401` if unauthenticated).
- `POST /api/auth/logout` — Clears `pf_session` cookie and optionally redirects to Entra logout endpoint.
- **Internal PostgREST JWT Minting (never sent to browser):** On every proxied `/rest/v1/*` request, `server/index.mjs` validates `pf_session`, signs a 60-second HS256 JWT with `POSTGREST_JWT_SECRET`:
  ```json
  {
    "role": "procureflow_authenticated",
    "sub": "<public.users.id UUID>",
    "email": "<user.email>",
    "aud": "authenticated",
    "exp": 1796180000
  }
  ```
  and forwards the request to `http://127.0.0.1:3001/...` with `Authorization: Bearer <internal_jwt>`.

#### 3.3 Drop-In Frontend Client Adapter (`lib/supabaseClient.ts` → `lib/apiClient.ts`)
Because `@supabase/postgrest-js` (bundled inside `@supabase/supabase-js`) speaks standard PostgREST HTTP, we can keep **all 300+ `.from()` and 22 `.rpc()` calls untouched** by replacing `lib/supabaseClient.ts` with a thin adapter that:
- Points `PostgrestClient` to `${window.location.origin}/rest/v1` with `credentials: 'include'` (cookie auth — zero API keys or anon keys in browser!).
- Implements the 7 `supabase.auth.*` methods actually used in the codebase (`getUser`, `getSession`, `onAuthStateChange`, `signInWithOAuth`, `signOut`, `setSession`, `updateUser`) against `/api/auth/*`.
- Implements `supabase.functions.invoke(name, { body })` against `POST /api/functions/${name}` (`credentials: 'include'`).
- Implements `supabase.storage.from(bucket).upload/download/getPublicUrl/createSignedUrl` against `/api/storage/${bucket}/*`.
- Replaces `supabase.channel(...)` in `services/realtimeNotificationService.ts` with `EventSource('/api/realtime/notifications')` (Phase 6).

**Audit all 25 `supabase.auth.*` call sites** (primarily `context/AppContext.tsx`, `components/Login.tsx`, `services/db.ts`, `services/siteApprovalWorkflowService.ts`) — specifically remove the single `supabase.auth.admin` client reference and move any admin user-provisioning call behind `POST /api/admin/users` on the BFF!

---

### Phase 4 — Edge Functions Migration & Retirement Matrix

All **16** currently deployed Supabase Edge Functions are accounted for below:

| # | Current Supabase Edge Function | Status | Target Destination | Trigger / Notes |
| :---: | :--- | :--- | :--- | :--- |
| 1 | `send-teams-notification` | **PORT** | Node BFF `POST /api/functions/send-teams-notification` | Dispatches 1:1 Teams Adaptive Cards v1.4 via Power Automate Flow Bot URL (`app_config` `teams_config`). |
| 2 | `teams-bot-webhook` | **PORT** | Node BFF `POST /api/functions/teams-bot-webhook` | **Important:** Update Teams Bot / Power Automate callback URL to `https://procureflow-app-spl.azurewebsites.net/api/functions/teams-bot-webhook`. |
| 3 | `send-notification-email` | **PORT** | Node BFF `POST /api/functions/send-notification-email` | Sends HTML summary emails via Microsoft Graph (`AZURE_CLIENT_ID/SECRET/TENANT_ID`). |
| 4 | `send-invite-email` | **PORT** | Node BFF `POST /api/functions/send-invite-email` | Sends 48h user onboarding invite via Microsoft Graph. |
| 5 | `directory-suggest` | **PORT** | Node BFF `POST /api/functions/directory-suggest` | Authenticated Entra/directory user autocomplete for Admin Panel. |
| 6 | `sync-directory` | **PORT** | `ETL01` Scheduled Task + BFF manual trigger `/api/functions/sync-directory` | Replaces `pg_cron` job #1 (`0 1 * * *`). Syncs Entra directory → `public.directory_users`. |
| 7 | `ingest-supplier-email` | **PORT** | `ETL01` Scheduled Task + BFF manual trigger `/api/functions/ingest-supplier-email` | Replaces `pg_cron` job #11 (`*/15 * * * *`) + GH Action step 1. Polls Graph mailbox, writes attachments to Azure Blob `supplier-inbox`, inserts `email_ingestion_queue`. |
| 8 | `escalate-overdue-pos` | **PORT** | `ETL01` Scheduled Task (`0 * * * *`) | Replaces `.github/workflows/escalate-overdue-pos.yml`. Transitions `PENDING_APPROVAL` > 72h to `ESCALATED` and dispatches COO Teams/Email alerts. |
| 9 | `notify-sla-breach` | **PORT** | `ETL01` Scheduled Task (`0 * * * *`) | Replaces `pg_cron` job #9. |
| 10 | `activate-future-prices` | **PORT** | `ETL01` Scheduled Task (`0 1 * * *`) | Replaces `pg_cron` job #8 (`execute_pricing_schedule`). |
| 11 | `sync-short-supply` | **PORT / ADAPT** | `ETL01` Scheduled Task / BFF route | Refactor data source from decommissioned Azure SQL to `DB01` `spl_selfhost` views. |
| 12 | `azure-db-proxy` | **RETIRE** | Decommission (Azure SQL retired `2026-11-18`) | Replace `services/azureDbService.ts` calls with direct `DB01` `spl_selfhost` read-only queries once `DATA-01` resolves; return graceful empty/disabled response in interim. |
| 13–16 | `check-azure-perms`, `check-azure-perms-v2`, `diagnostic-graph`, `send-invite-email-diagnostic`, `send-invite-email-diagnostic-v2`, `procureflow-owner-brand-smoke` | **RETIRE** | Do not migrate | One-off historical diagnostic/smoke functions. |

> **Porting Tip:** All 10 ported functions are standard TypeScript (`fetch` + `@supabase/supabase-js` admin client). In Node 20, replace `Deno.serve` with Express/Fastify handlers and replace `createClient(SUPABASE_URL, SERVICE_ROLE_KEY)` with a shared `pg.Pool` (`server/db.mjs`) or loopback PostgREST service-role client.

---

### Phase 5 — Storage Migration (`55 MB`, 2 Buckets)

Only **2 production buckets** exist in Supabase Storage:
- `feature-updates` — `18` objects (`41 MB`, private)
- `supplier-inbox` — `160` objects (`14 MB`, private)
*(Ignore `procureflow-owner-smoke-receipt` — `2` objects, `122 bytes`.)*

#### 5.1 Migration Steps
1. Create two private containers (`feature-updates`, `supplier-inbox`) in SPL's Azure Storage Account (or directories under `D:\SPL\procureflow-storage\` on `ETL01` if local-only).
2. Run `scripts/migration/migrate_storage.mjs` to iterate `storage.objects` for both buckets, download each file via Supabase Service Role API, compute SHA-256, upload to the target container preserving the exact `storage_path` key (so `email_ingestion_queue.storage_path` and `app_config` feature-update media paths require **zero DB path rewrites**!), and verify `178 / 178` SHA-256 matches.
3. Expose authenticated streaming endpoints in `server/storage.mjs`:
   - `GET /api/storage/:bucket/*` — verifies `pf_session`, streams blob with `Content-Type` and `Cache-Control: private, max-age=300`.
   - `POST /api/storage/:bucket/*` — verifies `pf_session` + role (`ADMIN` for `feature-updates`, service/admin for `supplier-inbox`), uploads blob.
   - `DELETE /api/storage/:bucket/*` — verifies `ADMIN` role.
4. Update the 3 storage call sites in code:
   - `services/db.ts` (`L1348`, `supplier-inbox` download)
   - `services/featureUpdateMedia.ts` (`L14`, `feature-updates` upload/read)
   - `scripts/drain_pending_inbox.ts` (`L145`, `supplier-inbox` download → reads directly from Azure Blob Storage / `ETL01` storage)

---

### Phase 6 — Realtime Notifications (`postgres_changes` → PG `LISTEN/NOTIFY` + SSE)

Only **one file** (`services/realtimeNotificationService.ts`) uses Supabase Realtime.

#### 6.1 Database Trigger on `DB01` (`procureflow`)
```sql
CREATE OR REPLACE FUNCTION public.notify_user_notification_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_notify(
    'procureflow_notifications',
    json_build_object(
      'event', TG_OP,
      'id', NEW.id,
      'user_id', NEW.user_id,
      'title', NEW.title,
      'is_read', NEW.is_read,
      'created_at', NEW.created_at
    )::text
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_notify_user_notification ON public.user_notifications;
CREATE TRIGGER trg_notify_user_notification
  AFTER INSERT OR UPDATE ON public.user_notifications
  FOR EACH ROW
  EXECUTE FUNCTION public.notify_user_notification_insert();
```

#### 6.2 Node BFF SSE Endpoint & Frontend Update
- In `server/realtime.mjs`: Maintain **one** dedicated `pg.Client` connection executing `LISTEN procureflow_notifications` (with auto-reconnect on disconnect). When a notification arrives, fan out over SSE (`text/event-stream`) only to connected clients whose validated `pf_session.userId === payload.user_id`, with a 25-second `: heartbeat\n\n` keepalive.
- In `services/realtimeNotificationService.ts`: Replace `supabase.channel(...)` with `new EventSource('/api/realtime/notifications', { withCredentials: true })`, pausing/reconnecting cleanly on `document.visibilitychange` (preserving our recent egress/idle-tab optimization!).

---

### Phase 7 — Scheduled Jobs Migration (`pg_cron` + GitHub Actions → `ETL01`)

Consolidate all **5 `pg_cron` jobs** and **2 GitHub Actions cron workflows** onto **`ETL01`** (`SPL-BMD-ETL01.spl.local`) as governed Scheduled Tasks under `\SPL\ProcureFlow-*` (or Dagster schedules on `SPLDataOpsDagsterDaemon`), running under `SYSTEM` / dedicated service identity decrypting `C:\ProgramData\SPL\PlatformOps\secrets\procureflow\procureflow_etl.dpapi.json`:

| Former Source | Schedule (UTC / AEDT) | New `ETL01` Job ID | Action |
| :--- | :--- | :--- | :--- |
| `pg_cron` #11 (`ingest-supplier-email-15m`) + GH Action `scheduled-stock-ingestion.yml` | Every 15 min (`*/15 * * * *`) | `\SPL\ProcureFlow-Supplier-SOH-Ingest` | Polls Graph mailbox → saves to `supplier-inbox` → runs `drain_pending_inbox.ts` against `DB01` `procureflow` |
| GH Action `escalate-overdue-pos.yml` | Hourly (`0 * * * *`) | `\SPL\ProcureFlow-Escalate-Overdue-POs` | Checks `PENDING_APPROVAL` > 72h, updates to `ESCALATED`, sends COO Teams/Email alert |
| `pg_cron` #9 (`check-sla-breaches-hourly`) | Hourly (`0 * * * *`) | `\SPL\ProcureFlow-SLA-Breach-Check` | Evaluates SLA breaches and dispatches alerts |
| `pg_cron` #1 (`nightly-directory-sync`) | Daily 01:00 UTC | `\SPL\ProcureFlow-Directory-Sync` | Syncs Entra ID users → `public.directory_users` |
| `pg_cron` #8 (`activate-future-prices-daily`) | Daily 01:00 UTC | `\SPL\ProcureFlow-Activate-Future-Prices` | Executes due `pricing_schedules` via `execute_pricing_schedule` |
| `pg_cron` #2 (`audit-purge`) | Daily 00:00 UTC | `\SPL\ProcureFlow-Audit-Purge` | Runs `SELECT public.purge_system_audit_logs(90);` on `DB01` |

**Post-Migration Cleanup:**
- Register all `\SPL\ProcureFlow-*` job IDs in `spl-self-host-platform/contracts/sources.json` and `SplAgentJeaModule.psm1` allowlist so agents can check job status via `spl-ctl job-status` (Tier 0) and invoke via `Invoke-SplApprovedJob` (Tier 1).
- Disable `.github/workflows/deploy-supabase.yml`, `.github/workflows/escalate-overdue-pos.yml`, and `.github/workflows/scheduled-stock-ingestion.yml`.
- Add `procureflow` DB to `ETL01` `SPLDataOpsBackup` / `Invoke-Db01OffHostBackup.ps1` encrypted off-host backup rotation (`OPS-01`).

---

### Phase 8 — Staging Rehearsal (`DEV01`), Production Cutover & Rollback Plan

#### 8.1 Staging Rehearsal on `DEV01` (Mandatory Sign-Off Before Prod Cutover)
1. Provision `procureflow_dev` on `SPL-BMD-DEV01.spl.local:5432` via `SPL.Dev01Release.Submit`.
2. Restore sanitized schema + snapshot of production data + run `verify_db_parity.py` (`0` mismatches).
3. Run `server/index.mjs` + PostgREST v12 locally or in an Azure App Service **Staging slot** pointed at `DEV01`.
4. Execute full functional test suite:
   - [ ] Entra ID OIDC login & logout (`Site User`, `Site Manager`, `ADMIN`).
   - [ ] Create new Purchase Request (`create_po_atomic`) → verify stock reservation & Stage 1 `PENDING_APPROVAL`.
   - [ ] Verify SoD blocks self-approval and `ADMIN` sees `Quick View` only.
   - [ ] Verify 1:1 Teams Approval Bot card dispatch + **Review in ProcureFlow** deep link (`/requests/<id>`).
   - [ ] Approve as assigned `Site Manager` → verify Stage 2 `APPROVED_PENDING_CONCUR_REQUEST`, 48h stock hold, and Teams card updates to `Already Actioned`.
   - [ ] Verify Realtime notification bell updates via SSE without page reload.
   - [ ] Link Concur Request # (`link_concur_request_number`) & Concur PO # (`link_concur_po_number`) → record delivery → verify Stage 6 `CLOSED`.
   - [ ] Verify `feature-updates` media playback and `supplier-inbox` Excel download/ingestion.
   - [ ] Run Playwright E2E suite (`npm test`) and startup/stock tests (`npm run test:startup`, `npm run test:stock`).

#### 8.2 Production Cutover Runbook (Estimated Maintenance Window: 30–45 Minutes, After Hours)
1. **T-24h:** Verify `OPS-01` backup receipt for `DB01`, confirm Azure Relay Hybrid Connection `myspl-relay / spl-bmd-db01-5432` is attached to `ProcureFlow-App-SPL`, confirm all secrets exist in `myspl-finance-kv` and `ETL01` DPAPI, and pre-sync all `178` storage files.
2. **T-00m (Freeze Window):**
   - Enable maintenance banner on `ProcureFlow-App-SPL` (returns `503 Maintenance in progress` for write traffic).
   - Pause all 5 `pg_cron` jobs on Supabase (`UPDATE cron.job SET active = false;`) and disable GitHub Actions cron workflows.
3. **T+05m (Final Delta Dump & Restore):**
   - Run `pg_dump --data-only` from Supabase `yasosgkznoxamysutxfc` (`~91 MB`).
   - Run `pg_restore` into `DB01` `procureflow` via `Invoke-DbOwnerRelease.ps1`.
   - Run sequence reset + `ANALYZE` + `verify_db_parity.py` (must report **`+0` parity across all 69 tables**).
   - Run final delta sync of `supplier-inbox` / `feature-updates` storage buckets.
4. **T+15m (Application & Webhook Cutover):**
   - Deploy updated `ProcureFlow-App-SPL` build (Node BFF + co-located PostgREST v12 + Entra OIDC + SSE) with `DB_HOST=SPL-BMD-DB01.spl.local`, `DB_NAME=procureflow`, `DB_SSLMODE=verify-full`, `DB_SSLROOTCERT=/home/site/wwwroot/certs/db01-ca.crt`.
   - Update Teams Bot / Power Automate webhook callback URL to `https://procureflow-app-spl.azurewebsites.net/api/functions/teams-bot-webhook`.
   - Enable the 6 `\SPL\ProcureFlow-*` Scheduled Tasks on `ETL01`.
5. **T+25m (Production Smoke Verification):**
   - Verify `/healthz` returns `{ db: "ok", postgrest: "ok", storage: "ok", realtime: "ok" }`.
   - Sign in as `ADMIN` and `SITE_MANAGER` via Entra ID; confirm dashboard loads cleanly with zero console errors.
   - Trigger **Send Test Alert** in `Workflows & Notifications Hub` → verify Teams 1:1 DM, Graph Email, and In-App SSE alert arrive.
   - Trigger `\SPL\ProcureFlow-Supplier-SOH-Ingest` once via `ETL01` JEA (`Invoke-SplApprovedJob`) and verify green exit code `0`.
6. **T+35m (Remove Maintenance Banner & Monitor):**
   - Open live traffic; monitor `ProcureFlow-App-SPL` logs, `DB01` `pg_stat_activity`, and `ETL01` task history for 24–72 hours.
7. **T+14 Days (Supabase Decommission):**
   - Keep Supabase `ProcureFlow_PROD` (`yasosgkznoxamysutxfc`) in **read-only warm standby** for 14 days (downgrade/remove Pro spend cap risk once zero traffic hits Supabase).
   - Take one final archived `pg_dump` to `\\10.11.1.171\D$\SPL\backups\supabase-procureflow-archive-YYYYMMDD\`, SHA-256 verify, then pause/delete Supabase project `yasosgkznoxamysutxfc` (and inactive projects `fawhsvhwddymcnwzteqx`, `romiwrrecuqokzgnvkyi`, `qaxqfugdshjdgkizymie` if approved).

#### 8.3 Immediate Rollback Plan (Zero Data Loss During Cutover Window)
If any smoke test fails before opening live traffic (or within the first hour):
1. Re-enable maintenance banner on `ProcureFlow-App-SPL`.
2. Disable `\SPL\ProcureFlow-*` tasks on `ETL01`.
3. Swap Azure App Service `ProcureFlow-App-SPL` back to the previous Supabase-backed deployment slot/commit (`1b22ee2`).
4. Revert Teams Bot webhook URL to `https://yasosgkznoxamysutxfc.supabase.co/functions/v1/teams-bot-webhook`.
5. Re-enable Supabase `pg_cron` jobs (`UPDATE cron.job SET active = true;`) and GitHub Actions cron workflows.
6. Remove maintenance banner — Supabase `yasosgkznoxamysutxfc` remains untouched and authoritative.

---

## 5. Complete Codebase & Infrastructure File Checklist

### `ProcureFlow-App` Repository
- [ ] **New `server/` directory:**
  - `server/index.mjs` — replaces `scripts/serve-production.mjs` (SPA static serving + API router + PostgREST child-process supervision + `/healthz`).
  - `server/auth.mjs` — Entra ID OIDC PKCE flow + HttpOnly `pf_session` + internal 60s PostgREST HS256 JWT minting.
  - `server/postgrestProxy.mjs` — reverse proxy `/rest/v1/*` → `127.0.0.1:3001` injecting internal JWT.
  - `server/storage.mjs` — authenticated Azure Blob Storage (or `ETL01`) proxy for `supplier-inbox` and `feature-updates`.
  - `server/realtime.mjs` — PG `LISTEN procureflow_notifications` → SSE `/api/realtime/notifications`.
  - `server/functions/*.mjs` — 10 ported Edge Functions (Teams Bot, Graph Email, Directory, SOH, SLA, Pricing).
  - `certs/db01-ca.crt` — public CA cert (`385EC147...B125F1`, non-secret) for `verify-full` from App Service.
- [ ] **Frontend & Scripts Updates:**
  - `lib/supabaseClient.ts` — convert to `lib/apiClient.ts` adapter (cookies + `/rest/v1`, `/api/auth/*`, `/api/functions/*`, `/api/storage/*`; remove `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`).
  - `services/realtimeNotificationService.ts` — switch `supabase.channel()` to SSE `EventSource('/api/realtime/notifications')`.
  - `services/azureDbService.ts` — retire `azure-db-proxy` (switch to `DB01` `spl_selfhost` or fail-closed stub pending `DATA-01`).
  - `services/db.ts`, `services/featureUpdateMedia.ts`, `scripts/drain_pending_inbox.ts` — switch storage calls to `/api/storage/*` & direct Blob/PG access.
  - `.github/workflows/main_procureflow-app-spl.yml` — remove `VITE_SUPABASE_*` build secrets; bundle `server/` and `postgrest` Linux binary.
  - Disable `.github/workflows/deploy-supabase.yml`, `escalate-overdue-pos.yml`, `scheduled-stock-ingestion.yml`.
- [ ] **Migration Tooling (`scripts/migration/`):**
  - `sanitize_supabase_schema.py` — strips Supabase-internal extensions/grants/publications from `pg_dump`.
  - `verify_db_parity.py` — automated 69-table row count & financial total parity check.
  - `migrate_storage.mjs` — 178-file SHA-256 verified bucket transfer.

### `spl-self-host-platform` Repository
- [ ] `contracts/environment.json` — add `procureflow` (`DB01`) and `procureflow_dev` (`DEV01`).
- [ ] `contracts/open_decisions.json` — add `PROCUREFLOW-MIG-01` sign-off and confirm `OPS-01` closure.
- [ ] `contracts/sources.json` & `ops/jea/SplAgentJeaModule.psm1` — register `\SPL\ProcureFlow-*` ETL01 job IDs.
- [ ] Release manifests under `sql/releases/procureflow/` (`01_provision_roles_and_db.sql`, `02_extensions_and_auth_shim.sql`, `03_schema_grants.sql`, `04_realtime_notify_trigger.sql`, plus `rollback.sql` & SHA-256 manifest).
- [ ] Run mandatory 4-command repo gate (`sync_readme.py --write/--check`, `tests/static`, `verify_evidence.py`).

---

## 6. Risk Register & Mitigations

| Risk | Severity | Mitigation |
| :--- | :---: | :--- |
| **Production `DB01` mutation before `OPS-01` backup custody** | **Critical** | Hard gate: `Invoke-DbOwnerRelease.ps1` will not run on `DB01` until `OPS-01` encrypted off-host backup + restore drill receipt is verified. |
| **`pg_hba.conf` UTF-8 BOM or `pg_ident.conf` trailing `/` breaks PG reload** | **High** | Always write config via `.NET UTF8Encoding($false)` (no BOM), never use trailing `/` in regexes, and verify `0` errors in `pg_hba_file_rules` / `pg_ident_file_mappings`. |
| **User UUID mismatch breaking `po_requests` / `po_approvals` / `site_approval_workflows`** | **High** | Preserve exact `public.users.id` UUIDs via `pg_dump --data-only`; map Entra login email → existing `public.users.id` in `server/auth.mjs` and inject that UUID as `sub` in PostgREST JWT. |
| **Teams Approval Bot cards stop updating after cutover** | **Medium** | Update Teams Bot & Power Automate HTTP trigger callback URLs during cutover window (`T+15m`) and verify with **Send Test Alert** before removing maintenance banner. |
| **Azure Relay Hybrid Connection latency or connection pool exhaustion** | **Medium** | Configure `pg.Pool` (`max: 15`, `idleTimeoutMillis: 30000`) and PostgREST `db-pool = 10` (`db-pool-acquisition-timeout = 10`); load-test on `DEV01` staging first. |
| **Unattended `ETL01` tasks breaking on AD password rotation** | **Medium** | Run all `\SPL\ProcureFlow-*` tasks under `SYSTEM` / non-human service identity with LocalMachine DPAPI secrets — never bind to `SPL\aaron.bell` or `SPL\abell.admin`. |
