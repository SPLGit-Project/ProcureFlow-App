#!/usr/bin/env python3
"""Automated 69-table row-count & key financial parity verifier (Supabase vs DB01/DEV01).

Usage:
  SOURCE_PG_DSN="postgresql://..." TARGET_PG_DSN="host=SPL-BMD-DB01.spl.local port=5432 dbname=procureflow user=procureflow_ro sslmode=verify-full sslrootcert=C:\\ProgramData\\SPL\\PlatformOps\\certs\\db01-ca.crt" \
    python scripts/migration/verify_db_parity.py
"""
from __future__ import annotations

import json
import os
import sys
from typing import Any

try:
    import psycopg
except ImportError:
    psycopg = None  # type: ignore


def fetch_table_counts(conn: Any) -> dict[str, int]:
    counts: dict[str, int] = {}
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT table_name
            FROM information_schema.tables
            WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
            ORDER BY table_name
            """
        )
        tables = [row[0] for row in cur.fetchall()]
        for tbl in tables:
            cur.execute(f'SELECT count(*) FROM public."{tbl}"')
            counts[tbl] = int(cur.fetchone()[0])
    return counts


def fetch_key_aggregates(conn: Any) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT status, count(*)
            FROM public.po_requests
            GROUP BY status
            ORDER BY status
            """
        )
        po_by_status = {str(k): int(v) for k, v in cur.fetchall()}
        cur.execute("SELECT COALESCE(ROUND(SUM(total_amount)::numeric, 2), 0)::text FROM public.po_requests")
        po_total = str(cur.fetchone()[0])
        cur.execute("SELECT count(*) FROM public.site_approval_workflows WHERE is_active = true")
        active_workflows = int(cur.fetchone()[0])
    return {
        "po_by_status": po_by_status,
        "po_total_amount": po_total,
        "active_site_workflows": active_workflows,
    }


def main() -> int:
    if psycopg is None:
        print("ERROR: psycopg (v3) is required. Install via: pip install psycopg[binary]", file=sys.stderr)
        return 2

    src_dsn = os.environ.get("SOURCE_PG_DSN", "").strip()
    dst_dsn = os.environ.get("TARGET_PG_DSN", "").strip()
    if not src_dsn or not dst_dsn:
        print("ERROR: Set SOURCE_PG_DSN and TARGET_PG_DSN environment variables.", file=sys.stderr)
        return 2

    with psycopg.connect(src_dsn) as src_conn, psycopg.connect(dst_dsn) as dst_conn:
        src_counts = fetch_table_counts(src_conn)
        dst_counts = fetch_table_counts(dst_conn)
        src_agg = fetch_key_aggregates(src_conn)
        dst_agg = fetch_key_aggregates(dst_conn)

    all_tables = sorted(set(src_counts) | set(dst_counts))
    mismatches = []
    for tbl in all_tables:
        s = src_counts.get(tbl)
        d = dst_counts.get(tbl)
        if s != d:
            mismatches.append({"table": tbl, "source": s, "target": d})

    agg_match = src_agg == dst_agg
    report = {
        "tables_checked": len(all_tables),
        "table_mismatches": mismatches,
        "aggregates_match": agg_match,
        "source_aggregates": src_agg,
        "target_aggregates": dst_agg,
        "parity_ok": len(mismatches) == 0 and agg_match,
    }
    print(json.dumps(report, indent=2))
    return 0 if report["parity_ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
