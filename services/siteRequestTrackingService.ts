import { supabase } from '../lib/supabaseClient.ts';

export const SITE_TRACKING_PAGE_SIZE = 25;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SiteTrackingRow {
  id: string;
  display_id: string | null;
  site_id: string;
  site_name: string;
  request_date: string | null;
  status: 'PENDING_APPROVAL' | 'ESCALATED';
}

export async function getSiteTrackingRows(
  input: { siteIds: string[]; query: string; offset: number } | { requestId: string },
  signal: AbortSignal,
): Promise<SiteTrackingRow[]> {
  const requestId = 'requestId' in input ? input.requestId : null;
  if (requestId !== null && !uuidPattern.test(requestId)) return [];
  const siteIds = 'siteIds' in input ? input.siteIds.filter(id => uuidPattern.test(id)) : [];
  if (requestId === null && siteIds.length === 0) return [];

  const { data, error } = await supabase.rpc('get_site_request_tracking_v1', {
    p_site_ids: requestId === null ? siteIds : null,
    p_request_id: requestId,
    p_query: 'query' in input ? input.query.trim().slice(0, 80) || null : null,
    p_offset: 'offset' in input ? input.offset : 0,
  }).abortSignal(signal);
  if (error) throw error;
  return (data ?? []) as SiteTrackingRow[];
}
