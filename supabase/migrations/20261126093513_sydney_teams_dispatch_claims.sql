CREATE TABLE IF NOT EXISTS public.teams_approval_dispatch_claims (
  event_key TEXT PRIMARY KEY,
  po_id UUID NOT NULL,
  site_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  recipient_aad_oid UUID,
  transport_mode TEXT NOT NULL DEFAULT 'PENDING',
  decision_stage TEXT NOT NULL DEFAULT 'CLAIMED',
  conversation_id TEXT,
  activity_id TEXT,
  http_status INTEGER,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_teams_approval_dispatch_claims_po_site
  ON public.teams_approval_dispatch_claims (po_id, site_id, claimed_at DESC);

ALTER TABLE public.teams_approval_dispatch_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teams_approval_dispatch_claims FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.teams_approval_dispatch_claims FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.teams_approval_dispatch_claims TO service_role;

DROP POLICY IF EXISTS "Service role manages teams_approval_dispatch_claims"
  ON public.teams_approval_dispatch_claims;
CREATE POLICY "Service role manages teams_approval_dispatch_claims"
  ON public.teams_approval_dispatch_claims
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);