import { createClient } from "jsr:@supabase/supabase-js@2";
import { verifiedWorkbook } from "./verifiedWorkbook.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const reportIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const safeAttachmentName = /^[a-z0-9][a-z0-9 ._()-]{0,149}[.]xlsx$/i;
const unavailable = (status: number) => new Response(null, { status, headers: corsHeaders });

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return unavailable(204);
  if (request.method !== "POST") return unavailable(405);
  const authorization = request.headers.get("Authorization");
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return unavailable(401);

  let reportId: unknown;
  try {
    reportId = (await request.json())?.report_id;
  } catch {
    return unavailable(400);
  }
  if (typeof reportId !== "string" || !reportIdPattern.test(reportId)) return unavailable(400);

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anonKey || !serviceKey) return unavailable(503);

  const auth = { persistSession: false, autoRefreshToken: false };
  const caller = createClient(url, anonKey, { auth, global: { headers: { Authorization: authorization! } } });
  const { data: identity, error: authError } = await caller.auth.getUser(token);
  if (authError || !identity.user) return unavailable(401);

  // Read through the same authenticated RLS policy as the Reports list.
  const { data: visible, error: accessError } = await caller.from("supplier_source_reports")
    .select("id,supplier_id,attachment_name").eq("id", reportId).maybeSingle();
  if (accessError) return unavailable(503);
  if (!visible || !safeAttachmentName.test(visible.attachment_name)) return unavailable(404);

  const server = createClient(url, serviceKey, { auth });
  const [review, original] = await Promise.all([
    server.from("supplier_source_reports").select("content_sha256,byte_size")
      .eq("id", visible.id).eq("supplier_id", visible.supplier_id)
      .eq("attachment_name", visible.attachment_name).is("revoked_at", null).maybeSingle(),
    server.from("email_ingestion_queue").select("storage_path")
      .eq("id", visible.id).eq("detected_supplier_id", visible.supplier_id)
      .eq("attachment_name", visible.attachment_name).eq("status", "PROCESSED").maybeSingle(),
  ]);
  if (review.error || original.error) return unavailable(503);
  if (!review.data || !original.data?.storage_path) return unavailable(404);

  // Return the verified bytes directly. The browser never receives a storage
  // path or a reusable signed URL, including when the incoming object changes.
  const { data: file, error: storageError } = await server.storage.from("supplier-inbox")
    .download(original.data.storage_path);
  if (storageError || !file) return unavailable(404);
  const bytes = await verifiedWorkbook(file, review.data.byte_size, review.data.content_sha256);
  if (!bytes) return unavailable(404);

  return new Response(bytes, {
    headers: {
      ...corsHeaders,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${visible.attachment_name}"`,
    },
  });
});
