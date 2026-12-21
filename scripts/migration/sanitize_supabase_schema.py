#!/usr/bin/env python3
"""Sanitize a Supabase pg_dump --schema=public --schema-only SQL file for DB01 PostgreSQL 17.11.

Strips Supabase-only extensions (pg_cron, pg_net, supabase_vault), supabase_realtime
publications, and grants/owners targeting Supabase-internal roles while preserving all
tables, views, indexes, constraints, triggers, functions, and RLS policies.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

DROP_LINE_PATTERNS = [
    re.compile(r"^\s*CREATE\s+EXTENSION\s+.*(pg_cron|pg_net|supabase_vault)\b", re.I),
    re.compile(r"^\s*COMMENT\s+ON\s+EXTENSION\s+.*(pg_cron|pg_net|supabase_vault)\b", re.I),
    re.compile(r"^\s*ALTER\s+PUBLICATION\s+supabase_realtime\b", re.I),
    re.compile(r"^\s*CREATE\s+PUBLICATION\s+supabase_realtime\b", re.I),
    re.compile(r"^\s*(GRANT|REVOKE)\s+.*\b(supabase_admin|supabase_auth_admin|supabase_storage_admin|supabase_realtime_admin|supabase_read_only_user|dashboard_user|pgbouncer|authenticator)\b", re.I),
    re.compile(r"^\s*ALTER\s+.*\s+OWNER\s+TO\s+\"?(supabase_admin|postgres|supabase_auth_admin)\"?;", re.I),
    re.compile(r"^\s*SET\s+transaction_timeout\s*=", re.I),
]


def sanitize_sql(raw: str) -> tuple[str, int]:
    out_lines: list[str] = []
    removed = 0
    for line in raw.splitlines():
        if any(pat.search(line) for pat in DROP_LINE_PATTERNS):
            out_lines.append(f"-- [stripped-supabase] {line}")
            removed += 1
        else:
            out_lines.append(line)
    return "\n".join(out_lines) + "\n", removed


def main() -> int:
    parser = argparse.ArgumentParser(description="Sanitize Supabase schema dump for DB01 PG 17")
    parser.add_argument("input_sql", type=Path)
    parser.add_argument("output_sql", type=Path)
    args = parser.parse_args()

    raw = args.input_sql.read_text(encoding="utf-8")
    cleaned, removed = sanitize_sql(raw)
    args.output_sql.write_text(cleaned, encoding="utf-8", newline="\n")
    print(f"Sanitized {args.input_sql} -> {args.output_sql} (stripped {removed} Supabase-only lines)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
