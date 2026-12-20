import { createClient } from "jsr:@supabase/supabase-js@2";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const safeName = /^[a-z0-9][a-z0-9 ._()-]{0,149}[.]xlsx$/i;
const notForUse = /(?:^|[^a-z0-9])do[\s._-]*not[\s._-]*use(?:[^a-z0-9]|$)/i;
const nameKey = (name: unknown) => typeof name === "string" ? name.trim().replace(/\s+/g, " ").toLowerCase() : "";
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const limit = 15_000_000;

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
  const authorization = request.headers.get("Authorization");
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
  let input: { action?: string; report_id?: string; digest?: string; offset?: number; review?: { supplier_id?: string; canonical_supplier_name?: string; detected_supplier_name?: string; report_date?: string | null; received_at?: string; attachment_name?: string; content?: boolean; supplier_and_date?: boolean; suitable?: boolean } };
  try { input = await request.json(); }
  catch { return json({ error: "INVALID_REQUEST" }, 400); }
  if (!input || typeof input !== "object" || Array.isArray(input)) return json({ error: "INVALID_REQUEST" }, 400);

  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anon || !service) return json({ error: "UNAVAILABLE" }, 503);
  const auth = { persistSession: false, autoRefreshToken: false };
  const caller = createClient(url, anon, { auth, global: { headers: { Authorization: authorization! } } });
  const { data: identity, error: identityError } = await caller.auth.getUser(token);
  if (identityError || !identity.user) return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
  const { data: allowed, error: accessError } = await caller.rpc("can_view_supplier_source_reports");
  if (accessError || !allowed) return json({ error: "ACCESS_DENIED" }, 403);

  // Temporary hold while transactional publication is being prepared.
  if (input.action === "publish") return json({ error: "PUBLICATION_PAUSED" }, 503);

  const server = createClient(url, service, { auth });
  if (input.action === "list") {
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) return json({ error: "INVALID_REQUEST" }, 400);
    const { data, error } = await server.from("email_ingestion_queue")
      .select("id,detected_supplier_id,detected_supplier_name,attachment_name,report_date,received_at")
      .eq("status", "PROCESSED").not("detected_supplier_id", "is", null).not("storage_path", "is", null)
      .ilike("attachment_name", "%.xlsx").order("received_at", { ascending: false }).order("id")
      .range(offset, offset + 99);
    if (error) return json({ error: "UNAVAILABLE" }, 503);
    const ids = [...new Set(data.map(row => row.detected_supplier_id))];
    const { data: suppliers, error: suppliersError } = ids.length
      ? await server.from("suppliers").select("id,name").in("id", ids)
      : { data: [], error: null };
    if (suppliersError) return json({ error: "UNAVAILABLE" }, 503);
    const names = new Map(suppliers.map(supplier => [supplier.id, supplier.name]));
    return json({
      reports: data.filter(row => safeName.test(row.attachment_name)).map(row => ({
        id: row.id, detected_supplier_id: row.detected_supplier_id, detected_supplier_name: row.detected_supplier_name, canonical_supplier_name: names.get(row.detected_supplier_id) ?? null,
        attachment_name: row.attachment_name, report_date: row.report_date, received_at: row.received_at,
      })),
      has_more: data.length === 100,
    });
  }

  if (!input.report_id || !uuid.test(input.report_id) || !["inspect", "publish"].includes(input.action ?? "")) {
    return json({ error: "INVALID_REQUEST" }, 400);
  }
  const { data: source, error: sourceError } = await server.from("email_ingestion_queue")
    .select("id,detected_supplier_id,detected_supplier_name,attachment_name,report_date,received_at,storage_path")
    .eq("id", input.report_id).eq("status", "PROCESSED").maybeSingle();
  if (sourceError) return json({ error: "UNAVAILABLE" }, 503);
  if (!source?.detected_supplier_id || !source.storage_path || !safeName.test(source.attachment_name)) {
    return json({ error: "NOT_AVAILABLE" }, 404);
  }

  if (input.action === "publish") {
    const review = input.review;
    if (notForUse.test(source.attachment_name)) return json({ error: "FILE_NOT_FOR_USE" }, 409);
    if (!review || review.content !== true || review.supplier_and_date !== true || review.suitable !== true) return json({ error: "REVIEW_REQUIRED" }, 400);
    const { data: supplier, error: supplierError } = await server.from("suppliers").select("name").eq("id", source.detected_supplier_id).maybeSingle();
    if (supplierError) return json({ error: "UNAVAILABLE" }, 503);
    if (!nameKey(source.detected_supplier_name) || nameKey(source.detected_supplier_name) !== nameKey(supplier?.name)) return json({ error: "SUPPLIER_MISMATCH" }, 409);
    if (review.supplier_id !== source.detected_supplier_id || review.canonical_supplier_name !== supplier?.name ||
        review.detected_supplier_name !== source.detected_supplier_name || review.report_date !== source.report_date ||
        review.received_at !== source.received_at || review.attachment_name !== source.attachment_name) return json({ error: "METADATA_CHANGED" }, 409);
  }

  const { data: file, error: downloadError } = await server.storage.from("supplier-inbox").download(source.storage_path);
  if (downloadError || !file || file.size < 1 || file.size > limit) return json({ error: "NOT_AVAILABLE" }, 404);
  const buffer = await file.arrayBuffer();
  if (input.action === "inspect") {
    return new Response(buffer, { headers: { ...headers, "Content-Type": "application/octet-stream" } });
  }

  if (!input.digest || !/^[a-f0-9]{64}$/.test(input.digest)) return json({ error: "INVALID_REQUEST" }, 400);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)), n => n.toString(16).padStart(2, "0")).join("");
  if (digest !== input.digest) return json({ error: "FILE_CHANGED" }, 409);
  const [{ data: actor, error: actorError }, { data: supplier, error: supplierError }] = await Promise.all([
    server.from("users").select("id").eq("auth_user_id", identity.user.id).eq("role_id", "ADMIN").eq("status", "APPROVED").maybeSingle(),
    server.from("suppliers").select("name").eq("id", source.detected_supplier_id).maybeSingle(),
  ]);
  if (actorError || supplierError) return json({ error: "UNAVAILABLE" }, 503);
  if (!actor || !supplier?.name) return json({ error: "ACCESS_DENIED" }, 403);
  const { error: insertError } = await server.from("supplier_source_reports").insert({
    id: source.id,
    supplier_id: source.detected_supplier_id,
    supplier_name: supplier.name,
    attachment_name: source.attachment_name,
    report_date: source.report_date,
    received_at: source.received_at,
    content_sha256: digest,
    byte_size: file.size,
    reviewed_at: new Date().toISOString(),
    reviewed_by: actor.id,
    review_basis: "Administrator attested workbook inspection, supplier and date, and suitability for use",
  });
  if (insertError?.code === "23505") return json({ error: "ALREADY_REGISTERED" }, 409);
  if (insertError) return json({ error: "UNAVAILABLE" }, 503);
  return json({ status: "REGISTERED" });
});
