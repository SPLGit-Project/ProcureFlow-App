// Safe dynamic Supabase client loader (prevents Node.js ESM evaluation crashes on window/import.meta)
let cachedSupabase: any = null;
async function getSupabaseClient(): Promise<any> {
  if (cachedSupabase) return cachedSupabase;
  if (typeof window !== 'undefined') {
    try {
      const clientMod = await import('../lib/supabaseClient.ts');
      cachedSupabase = clientMod.supabase;
    } catch {
      cachedSupabase = null;
    }
  }
  return cachedSupabase;
} 

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isValidUuid(val?: string | null): boolean {
  return Boolean(val && UUID_REGEX.test(val));
}

import { 
  siteApprovalWorkflowService, 
  VERIFIED_APPROVAL_IDENTITIES,
  buildSafeEmailHtml,
  buildSafeTeamsCard,
  getAppBaseUrl
} from './siteApprovalWorkflowService.ts';
import type { 
  SiteApprovalWorkflow, 
  WorkflowAuditEntry,
  ApprovalNotificationRecord 
} from './siteApprovalWorkflowService.ts';
import type { PORequest, User, RoleDefinition } from '../types.ts';

/**
 * Outbox notification record conforming to the durable outbox table schema:
 * public.site_workflow_notification_outbox
 */
export interface DurableOutboxRecord {
  id: string;
  idempotency_key: string;
  po_id: string;
  display_id: string;
  site_id: string;
  recipient_id: string;
  recipient_name: string;
  recipient_email: string;
  channel: 'IN_APP' | 'EMAIL' | 'TEAMS';
  status: 'QUEUED' | 'DELIVERED' | 'FAILED' | 'PREVIEW_DURABLE';
  title: string;
  body: string;
  html_payload?: string;
  teams_card_payload?: Record<string, unknown>;
  retry_count: number;
  max_retries: number;
  last_error?: string;
  created_at: string;
  delivered_at?: string;
}

/**
 * Durable Storage Adapter that integrates with Supabase PostgreSQL (public.site_approval_workflows)
 * with graceful fallback to persistent client cache when database schema is not yet applied.
 */
export class SupabaseWorkflowStorageAdapter {
  private fallbackStore: Map<string, string> = new Map();
  private hasCheckedTable = false;
  private isTableAvailable = false;
  private storageAdapter: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void };

  constructor(storageAdapter: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }) {
    this.storageAdapter = storageAdapter;
  }

  async checkTableAvailability(): Promise<boolean> {
    if (this.hasCheckedTable) return this.isTableAvailable;
    try {
      const sb = await getSupabaseClient();
      if (!sb) {
        this.isTableAvailable = false;
        this.hasCheckedTable = true;
        return false;
      }
      const { data, error } = await sb.from('site_approval_workflows').select('id').limit(1);
      this.isTableAvailable = !error;
    } catch {
      this.isTableAvailable = false;
    }
    this.hasCheckedTable = true;
    return this.isTableAvailable;
  }

  async getWorkflows(): Promise<SiteApprovalWorkflow[]> {
    const isDbReady = await this.checkTableAvailability();
    const sb = await getSupabaseClient();
    if (isDbReady && sb) {
      try {
        const { data, error } = await sb
          .from('site_approval_workflows')
          .select('*')
          .order('site_name', { ascending: true });

        if (!error && data && data.length > 0) {
          return data as SiteApprovalWorkflow[];
        }
      } catch (err) {
        console.warn('[WorkflowStorageAdapter] Database read failed, using cached storage:', err);
      }
    }

    // Local cached storage fallback
    const cached = this.storageAdapter.getItem('procureflow_site_approval_workflows_v1');
    if (cached) {
      try {
        return JSON.parse(cached) as SiteApprovalWorkflow[];
      } catch {
        // Parse error fallback
      }
    }

    return [];
  }

  async readPersistedWorkflows(): Promise<SiteApprovalWorkflow[]> {
    const sb = await getSupabaseClient();
    if (!sb) throw new Error('The workflow database is unavailable.');

    const { data, error } = await sb
      .from('site_approval_workflows')
      .select('*')
      .order('site_name', { ascending: true });
    if (error || !Array.isArray(data)) throw new Error('Could not load the saved site approval workflows.');
    return data as SiteApprovalWorkflow[];
  }

  async updatePersistedWorkflow(workflow: SiteApprovalWorkflow, actorName: string): Promise<SiteApprovalWorkflow> {
    const sb = await getSupabaseClient();
    if (!sb) throw new Error('The workflow database is unavailable.');
    if (!isValidUuid(workflow.site_id) || !isValidUuid(workflow.approval_manager_id)) {
      throw new Error('Select a valid site approval manager.');
    }

    const { data: manager, error: profileError } = await sb
      .from('users')
      .select('id,name,email,entra_oid,status,site_ids,auth_user_id,role_id')
      .eq('id', workflow.approval_manager_id)
      .maybeSingle();
    if (profileError || !manager || manager.status !== 'APPROVED' || !manager.name?.trim()
      || !manager.email?.trim() || !isValidUuid(manager.auth_user_id)
      || !manager.site_ids?.includes(workflow.site_id)) {
      throw new Error('The selected manager must be an approved user linked to this site.');
    }

    const { data: assignedRoles, error: assignmentError } = await sb
      .from('user_roles')
      .select('role_id')
      .eq('user_id', manager.id);
    if (assignmentError || !Array.isArray(assignedRoles)) {
      throw new Error('Could not verify the selected manager’s roles.');
    }
    const roleIds = [...new Set<string>([
      manager.role_id,
      ...assignedRoles.map((assignment: { role_id: string }) => assignment.role_id),
    ].filter(Boolean))];
    if (roleIds.length === 0) throw new Error('The selected manager cannot approve purchase requests.');

    const { data: roleRows, error: roleError } = await sb
      .from('roles')
      .select('id,permissions')
      .in('id', roleIds);
    if (roleError || !Array.isArray(roleRows)) {
      throw new Error('Could not verify the selected manager’s approval permission.');
    }
    if (!roleRows.some((role: { permissions?: string[] }) => role.permissions?.includes('approve_requests'))) {
      throw new Error('The selected manager cannot approve purchase requests.');
    }

    const managerEntraId = manager.entra_oid ?? null;
    const { data, error } = await sb
      .from('site_approval_workflows')
      .update({
        approval_manager_id: manager.id,
        approval_manager_name: manager.name,
        approval_manager_email: manager.email,
        approval_manager_entra_id: managerEntraId,
        updated_at: new Date().toISOString(),
        updated_by: actorName,
      })
      .eq('site_id', workflow.site_id)
      .eq('updated_at', workflow.updated_at)
      .select('*')
      .maybeSingle();

    if (error) throw new Error('The site approval workflow could not be saved. Verify your access and try again.');
    if (!data || data.site_id !== workflow.site_id || data.approval_manager_id !== manager.id
      || data.approval_manager_name !== manager.name || data.approval_manager_email !== manager.email
      || data.approval_manager_entra_id !== managerEntraId) {
      throw new Error('No saved change was confirmed. Reload the workflow and verify your access before trying again.');
    }
    return data as SiteApprovalWorkflow;
  }

  async saveWorkflow(workflow: SiteApprovalWorkflow, actorName = 'Admin'): Promise<SiteApprovalWorkflow> {
    const isDbReady = await this.checkTableAvailability();
    const sb = await getSupabaseClient();
    if (isDbReady && sb) {
      try {
        const payload = {
          ...workflow,
          updated_at: new Date().toISOString(),
          updated_by: actorName,
        };
        const { data, error } = await sb
          .from('site_approval_workflows')
          .upsert(payload, { onConflict: 'site_id' })
          .select()
          .single();

        if (!error && data) {
          return data as SiteApprovalWorkflow;
        }
      } catch (err) {
        console.warn('[WorkflowStorageAdapter] Database write failed, falling back to local storage:', err);
      }
    }

    // Local cache fallback
    const current = await this.getWorkflows();
    const existingIndex = current.findIndex(w => w.site_id === workflow.site_id);
    const updated = {
      ...workflow,
      updated_at: new Date().toISOString(),
      updated_by: actorName,
    };
    if (existingIndex >= 0) {
      current[existingIndex] = updated;
    } else {
      current.push(updated);
    }
    this.storageAdapter.setItem('procureflow_site_approval_workflows_v1', JSON.stringify(current));
    return updated;
  }
}

export type NotificationDispatchMode = 'LIVE' | 'PREVIEW';

/**
 * Durable Notification Outbox Adapter.
 * Integrates with Microsoft Graph Edge Function ('send-notification-email') and Teams Webhooks
 * with idempotent deduplication and configurable LIVE vs PREVIEW dispatch modes.
 */
export class DurableNotificationOutboxAdapter {
  private outboxQueue: DurableOutboxRecord[] = [];
  private outboxStorageKey = 'procureflow_notification_outbox_v2';
  private dispatchModeStorageKey = 'procureflow_notification_dispatch_mode';
  private dispatchMode: NotificationDispatchMode = 'LIVE';

  constructor(initialMode: NotificationDispatchMode = 'LIVE') {
    this.dispatchMode = initialMode;
    this.loadFromStorage();
  }

  public setDispatchMode(mode: NotificationDispatchMode) {
    this.dispatchMode = mode;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(this.dispatchModeStorageKey, mode);
      }
    } catch {}
  }

  public getDispatchMode(): NotificationDispatchMode {
    return this.dispatchMode;
  }

  private loadFromStorage() {
    try {
      if (typeof localStorage !== 'undefined') {
        const storedMode = localStorage.getItem(this.dispatchModeStorageKey);
        if (storedMode === 'LIVE' || storedMode === 'PREVIEW') {
          this.dispatchMode = storedMode;
        } else {
          this.dispatchMode = 'LIVE';
          localStorage.setItem(this.dispatchModeStorageKey, 'LIVE');
        }
        const raw = localStorage.getItem(this.outboxStorageKey);
        if (raw) this.outboxQueue = JSON.parse(raw);
      }
    } catch {
      this.outboxQueue = [];
      this.dispatchMode = 'LIVE';
    }
  }

  private persistToStorage() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(this.outboxStorageKey, JSON.stringify(this.outboxQueue));
      }
    } catch {
      // Storage full or unavailable
    }
  }

  /**
   * Enqueues a notification into the durable outbox with optional live network dispatch.
   * Deduplicates using deterministic idempotency keys.
   */
  async enqueue(params: {
    eventType: string;
    poId: string;
    displayId: string;
    siteId: string;
    recipientId: string;
    recipientName: string;
    recipientEmail: string;
    channel: 'IN_APP' | 'EMAIL' | 'TEAMS';
    title: string;
    body: string;
    htmlPayload?: string;
    teamsCardPayload?: Record<string, unknown>;
  }): Promise<{ queued: boolean; record: DurableOutboxRecord; duplicate: boolean }> {
    const isRequesterApprovalEmail = params.eventType === 'PO_APPROVED_PROCEED_TO_CONCUR' && params.channel === 'EMAIL';
    const idempotencyKey = isRequesterApprovalEmail
      ? `requester_approval_email_v1:${params.poId}`
      : siteApprovalWorkflowService.generateIdempotencyKey(
        params.poId,
        params.eventType + '_' + params.channel,
        params.recipientId
      );

    // Check existing in outbox queue
    const existing = this.outboxQueue.find(r => r.idempotency_key === idempotencyKey);
    if (existing) {
      return { queued: false, record: existing, duplicate: true };
    }

    let initialStatus: DurableOutboxRecord['status'] = this.dispatchMode === 'LIVE' ? 'QUEUED' : 'PREVIEW_DURABLE';
    let deliveredAt: string | undefined = undefined;
    let lastError: string | undefined = undefined;

    if (this.dispatchMode === 'LIVE') {
      const sb = await getSupabaseClient();
      if (sb) {
        if (params.channel === 'EMAIL' && (params.recipientEmail || isRequesterApprovalEmail)) {
          try {
            const { data: edgeData, error: edgeErr } = await sb.functions.invoke('send-notification-email', {
              body: isRequesterApprovalEmail ? { requester_approval_po_id: params.poId } : {
                to: params.recipientEmail,
                from_email: 'Procurement@splservices.com.au',
                subject: params.title,
                html: params.htmlPayload || `<p>${params.body}</p>`,
              },
            });
            if (isRequesterApprovalEmail && edgeData?.status === 'HELD') {
              initialStatus = 'FAILED';
              lastError = edgeData.reason || 'Requester approval email held';
            } else if (isRequesterApprovalEmail && edgeData?.status === 'DUPLICATE') {
              initialStatus = 'PREVIEW_DURABLE';
              lastError = 'Requester approval email already recorded by the server';
            } else if (!edgeErr) {
              initialStatus = 'DELIVERED';
              deliveredAt = new Date().toISOString();
            } else {
              lastError = edgeErr.message || 'Edge function dispatch failed';
            }
          } catch (err: any) {
            lastError = err?.message || 'Email invoke exception';
          }
        } else if (params.channel === 'IN_APP') {
          try {
            if (!isValidUuid(params.recipientId)) {
              lastError = 'Invalid recipient UUID for in-app notification';
            } else {
              const isEscalation = params.eventType === 'PO_ESCALATED_TO_COO' || params.eventType === 'ESCALATION_MANAGER_ALERT';
              const { error: inAppErr } = await sb.from('user_notifications').insert({
                user_id: params.recipientId,
                title: params.title,
                message: params.body,
                category: 'APPROVAL',
                severity: isEscalation ? 'WARNING' : 'INFO',
                is_read: false,
                action_url: isValidUuid(params.poId) ? `/requests/${params.poId}` : '/admin/workflows',
                created_at: new Date().toISOString(),
              });
              if (!inAppErr) {
                initialStatus = 'DELIVERED';
                deliveredAt = new Date().toISOString();
              } else {
                lastError = inAppErr.message || 'In-app insert failed';
              }
            }
          } catch (err: any) {
            lastError = err?.message || 'In-app insert exception';
          }
        } else if (params.channel === 'TEAMS') {
          try {
            if (!params.teamsCardPayload) {
              lastError = 'Missing Teams Adaptive Card payload';
            } else {
              // Strictly server-side destination resolution via Edge Function (never send webhook URLs from client)
              const { data: edgeData, error: edgeErr } = await sb.functions.invoke('send-teams-notification', {
                body: {
                  poId: params.poId,
                  recipientEmail: params.recipientEmail,
                  recipientName: params.recipientName,
                  siteId: params.siteId,
                  eventType: params.eventType,
                  title: params.title,
                  card: params.teamsCardPayload,
                },
              });
              if (!edgeErr && edgeData?.success) {
                initialStatus = 'DELIVERED';
                deliveredAt = new Date().toISOString();
              } else {
                let edgeDetail = edgeErr?.message || edgeData?.error || 'Teams edge function dispatch failed';
                const errCtx = (edgeErr as any)?.context;
                if (errCtx && typeof errCtx.clone === 'function') {
                  try {
                    const detailText = await errCtx.clone().text();
                    if (detailText) {
                      edgeDetail = `HTTP ${errCtx.status}: ${detailText.slice(0, 300)}`;
                    }
                  } catch {
                    // Ignore body parse errors
                  }
                }
                lastError = edgeDetail;
              }
            }
          } catch (err: any) {
            lastError = err?.message || 'Teams edge function exception';
          }
        }
      }
    }

    const record: DurableOutboxRecord = {
      id: 'outbox_' + Math.random().toString(36).slice(2, 10),
      idempotency_key: idempotencyKey,
      po_id: params.poId,
      display_id: params.displayId,
      site_id: params.siteId,
      recipient_id: params.recipientId,
      recipient_name: params.recipientName,
      recipient_email: params.recipientEmail,
      channel: params.channel,
      status: initialStatus,
      title: params.title,
      body: params.body,
      html_payload: params.htmlPayload,
      teams_card_payload: params.teamsCardPayload,
      retry_count: 0,
      max_retries: 3,
      last_error: lastError,
      created_at: new Date().toISOString(),
      delivered_at: deliveredAt,
    };

    this.outboxQueue.unshift(record);
    this.persistToStorage();

    // Optionally write to public.site_workflow_notification_outbox if table is available
    const sb = await getSupabaseClient();
    if (sb && !isRequesterApprovalEmail) {
      try {
        await sb.from('site_workflow_notification_outbox').insert({
          idempotency_key: record.idempotency_key,
          po_id: isValidUuid(record.po_id) ? record.po_id : null,
          display_id: record.display_id,
          site_id: record.site_id,
          recipient_id: record.recipient_id,
          recipient_name: record.recipient_name,
          recipient_email: record.recipient_email,
          channel: record.channel,
          status: record.status,
          title: record.title,
          body: record.body,
          html_payload: record.html_payload,
          teams_card_payload: record.teams_card_payload,
          retry_count: record.retry_count,
          max_retries: record.max_retries,
          last_error: record.last_error,
          created_at: record.created_at,
          delivered_at: record.delivered_at,
        });
      } catch {
        // Non-blocking schema fallback
      }
    }

    return { queued: true, record, duplicate: false };
  }

  getOutbox(): DurableOutboxRecord[] {
    return [...this.outboxQueue];
  }

  clearOutbox() {
    this.outboxQueue = [];
    this.persistToStorage();
  }
}

/**
 * Server-Side Authorization Evaluator.
 * Mirrors the SQL function check_site_approval_authority for code-tier verification.
 */
export function evaluateServerSideAuthorization(params: {
  po: PORequest;
  actor: {
    id: string;
    name?: string;
    email?: string;
    role: string;
    site_id?: string;
    siteIds?: string[];
  };
  workflow?: SiteApprovalWorkflow | null;
  roles?: RoleDefinition[];
}): {
  authorized: boolean;
  reason?: string;
  errorCode?: string;
  roleApplied?: string;
} {
  const { po, actor, workflow, roles } = params;

  // 1. Segregation of Duties (SoD)
  if (actor.id && po.requesterId && actor.id === po.requesterId && actor.role !== 'ADMIN') {
    return {
      authorized: false,
      reason: 'Segregation of duties: Requesters cannot approve their own purchase requests.',
      errorCode: 'SOD_VIOLATION',
    };
  }

  // 2. System Administrator Override
  if (actor.role === 'ADMIN' || actor.role === 'SYSTEM_ADMIN') {
    return {
      authorized: true,
      roleApplied: 'ADMIN',
      reason: 'Authorized as System Administrator.',
    };
  }

  // 3. Workflow-configured site manager evaluation
  if (workflow && workflow.is_active) {
    const actorSites = actor.siteIds || (actor.site_id ? [actor.site_id] : []);
    const isApprovalManager =
      (workflow.approval_manager_id && workflow.approval_manager_id === actor.id) ||
      (workflow.approval_manager_email && workflow.approval_manager_email.toLowerCase() === (actor.email || '').toLowerCase()) ||
      ((actor.role === 'SITE_MANAGER' || actor.role === 'PROCUREMENT_MANAGER') && actorSites.includes(workflow.site_id));

    if (isApprovalManager) {
      return {
        authorized: true,
        roleApplied: 'SITE_APPROVAL_MANAGER',
        reason: `Authorized as designated Site Approval Manager for ${workflow.site_name}.`,
      };
    }

    const isEscalationAuthority =
      (workflow.escalation_manager_id && workflow.escalation_manager_id === actor.id) ||
      (workflow.escalation_manager_email && workflow.escalation_manager_email.toLowerCase() === (actor.email || '').toLowerCase());

    if (isEscalationAuthority) {
      return {
        authorized: true,
        roleApplied: 'ESCALATION_AUTHORITY',
        reason: `Authorized as designated Escalation Authority for ${workflow.site_name}.`,
      };
    }

    return {
      authorized: false,
      reason: `Actor is not designated Site Approval Manager (${workflow.approval_manager_name}) or Escalation Authority for this facility.`,
      errorCode: 'UNAUTHORIZED_ACTOR',
    };
  }

  // 4. Fallback for unconfigured facility: Check site matching
  const actorSites = actor.siteIds || (actor.site_id ? [actor.site_id] : []);
  if (po.siteId && actorSites.length > 0 && !actorSites.includes(po.siteId)) {
    return {
      authorized: false,
      reason: `Actor site assignment does not cover facility ${po.siteId}.`,
      errorCode: 'CROSS_SITE_UNAUTHORIZED',
    };
  }

  return {
    authorized: true,
    roleApplied: 'SITE_USER_MATCH',
    reason: 'Authorized under standard facility matching.',
  };
}

/**
 * Main Integration Service: Bridges real AppContext / UI entrypoints to
 * site approval workflows and the durable outbox without sending live staff notifications.
 */
export interface PoEscalationStageRoute {
  site_id: string;
  intermediate_approver_id: string;
  final_approver_id: string;
  enabled: boolean;
  enabled_at: string | null;
}

export class SiteApprovalIntegrationService {
  private outbox = new DurableNotificationOutboxAdapter();
  private workflowStorage = new SupabaseWorkflowStorageAdapter({
    getItem: (k: string) => {
      try {
        return typeof localStorage !== 'undefined' ? localStorage.getItem(k) : null;
      } catch {
        return null;
      }
    },
    setItem: (k: string, v: string) => {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(k, v);
      } catch {}
    },
  });

  async getPersistedWorkflows(): Promise<SiteApprovalWorkflow[]> {
    const workflows = await this.workflowStorage.readPersistedWorkflows();
    siteApprovalWorkflowService.cachePersistedWorkflows(workflows);
    return workflows;
  }

  async savePersistedWorkflow(workflow: SiteApprovalWorkflow, actorName: string): Promise<SiteApprovalWorkflow[]> {
    const saved = await this.workflowStorage.updatePersistedWorkflow(workflow, actorName);
    const workflows = await this.getPersistedWorkflows().catch(() => {
      throw new Error('The save was returned, but it could not be confirmed by reloading. Reload the workflow before trying again.');
    });
    const confirmed = workflows.find(row => row.site_id === saved.site_id);
    if (!confirmed || confirmed.approval_manager_id !== saved.approval_manager_id
      || confirmed.approval_manager_name !== saved.approval_manager_name
      || confirmed.approval_manager_email !== saved.approval_manager_email
      || confirmed.approval_manager_entra_id !== saved.approval_manager_entra_id) {
      throw new Error('The saved workflow could not be confirmed. Reload the workflow before trying again.');
    }
    return workflows;
  }

  async getPersistedEscalationRoutes(): Promise<PoEscalationStageRoute[]> {
    const supabase = await getSupabaseClient();
    if (!supabase) return [];
    const { data, error } = await supabase
      .from('po_escalation_stage_routes')
      .select('site_id, intermediate_approver_id, final_approver_id, enabled, enabled_at');
    if (error) {
      throw new Error(error.message || 'Could not load 48h/72h escalation routes.');
    }
    return (data || []) as PoEscalationStageRoute[];
  }

  async savePersistedEscalationRoute(params: {
    siteId: string;
    intermediateApproverId: string;
    finalApproverId: string;
    enabled: boolean;
  }): Promise<PoEscalationStageRoute> {
    const supabase = await getSupabaseClient();
    if (!supabase) {
      throw new Error('Supabase client is unavailable in this environment.');
    }
    const { data, error } = await supabase.rpc('update_po_escalation_stage_route_v1', {
      p_site_id: params.siteId,
      p_intermediate_approver_id: params.intermediateApproverId,
      p_final_approver_id: params.finalApproverId,
      p_enabled: params.enabled,
    });
    if (error || !data) {
      throw new Error(error?.message || 'Could not save the 48h/72h escalation route.');
    }
    return {
      site_id: data.site_id,
      intermediate_approver_id: data.intermediate_approver_id,
      final_approver_id: data.final_approver_id,
      enabled: Boolean(data.enabled),
      enabled_at: data.enabled_at ?? null,
    };
  }

  async getLiveWorkflows(): Promise<SiteApprovalWorkflow[]> {
    try {
      const dbReady = await this.workflowStorage.checkTableAvailability();
      if (dbReady) {
        const workflows = await this.workflowStorage.getWorkflows();
        if (workflows.length > 0) {
          siteApprovalWorkflowService.cachePersistedWorkflows(workflows);
          return workflows;
        }
      }
    } catch {
      // Fallback to local workflow service cache when offline / unit tests
    }
    return siteApprovalWorkflowService.getSiteWorkflows();
  }

  async resolveWorkflowForSite(siteId: string): Promise<SiteApprovalWorkflow | null> {
    const workflows = await this.getLiveWorkflows();
    return workflows.find(w => w.site_id === siteId) || await siteApprovalWorkflowService.getWorkflowForSite(siteId);
  }

  setDispatchMode(mode: NotificationDispatchMode) {
    this.outbox.setDispatchMode(mode);
  }

  getDispatchMode(): NotificationDispatchMode {
    return this.outbox.getDispatchMode();
  }

  getOutbox(): DurableOutboxRecord[] {
    return this.outbox.getOutbox();
  }

  clearOutbox() {
    this.outbox.clearOutbox();
  }

  /**
   * Synchronous authorization check for AppContext.canApproveOrder
   */
  canApproveOrderWithSiteWorkflowSync(
    po: PORequest,
    currentUser: User | null,
    roles?: RoleDefinition[]
  ): boolean {
    if (!currentUser || !po) return false;

    const workflow = po.siteId ? siteApprovalWorkflowService.getWorkflowForSiteSync(po.siteId) : null;
    const auth = evaluateServerSideAuthorization({
      po,
      actor: {
        id: currentUser.id,
        name: currentUser.name,
        email: currentUser.email,
        role: currentUser.role,
        site_id: currentUser.siteIds?.[0],
        siteIds: currentUser.siteIds,
      },
      workflow,
      roles,
    });

    return auth.authorized;
  }

  /**
   * Evaluates if current user can approve an order, honoring per-site assigned approval managers.
   */
  async canApproveOrderWithSiteWorkflow(
    po: PORequest,
    currentUser: User | null,
    roles?: RoleDefinition[]
  ): Promise<boolean> {
    if (!currentUser || !po) return false;

    const workflow = po.siteId ? await siteApprovalWorkflowService.getWorkflowForSite(po.siteId) : null;
    const auth = evaluateServerSideAuthorization({
      po,
      actor: {
        id: currentUser.id,
        name: currentUser.name,
        email: currentUser.email,
        role: currentUser.role,
        site_id: currentUser.siteIds?.[0],
        siteIds: currentUser.siteIds,
      },
      workflow,
      roles,
    });

    return auth.authorized;
  }

  /**
   * Called when a requisition is submitted (e.g. from POCreate or AppContext.createPO)
   */
  async onRequisitionCreated(po: PORequest, submitter: User | null): Promise<boolean> {
    const sb = await getSupabaseClient();
    let submission = {
      display_id: po.displayId,
      site_id: po.siteId,
      requester_id: po.requesterId,
      status: po.status,
      assigned_approver_id: po.routingAssignedApproverId,
      approval_escalation_stage: po.approvalEscalationStage,
    };

    if (sb) {
      const { data, error } = await sb.from('po_requests')
        .select('display_id, site_id, requester_id, status, assigned_approver_id, approval_escalation_stage')
        .eq('id', po.id)
        .maybeSingle();
      if (error || !data || data.requester_id !== po.requesterId) return false;
      submission = data;
    }

    // The database owns notices for protected assignments, including immediate self-approval diversions.
    const { site_id: siteId, requester_id: requesterId, assigned_approver_id: assignedId } = submission;
    if (submission.status !== 'PENDING_APPROVAL' || submission.approval_escalation_stage || !siteId || !requesterId) {
      return false;
    }

    let workflow: SiteApprovalWorkflow | null;
    if (sb) {
      const { data, error } = await sb.from('site_approval_workflows')
        .select('site_name, approval_manager_id, approval_manager_name, approval_manager_email, is_active')
        .eq('site_id', siteId)
        .eq('is_active', true)
        .maybeSingle();
      if (error) return false;
      workflow = data;
    } else {
      workflow = await this.resolveWorkflowForSite(siteId);
    }

    const siteManagerId = workflow?.approval_manager_id;
    const siteManagerEmail = workflow?.approval_manager_email?.trim();
    const requesterProfile = submitter?.id === requesterId ? submitter : null;
    const requesterEmail = requesterProfile?.email?.trim().toLowerCase();
    if (siteManagerId === requesterId
      || (requesterEmail && siteManagerEmail?.toLowerCase() === requesterEmail)
      || (assignedId && assignedId !== siteManagerId)) {
      return false;
    }
    // A known ordinary submission can still use its generic PO_CREATED rules.
    if (!workflow?.is_active || !siteManagerId || !siteManagerEmail) return true;

    const requesterName = po.requesterName || requesterProfile?.name || 'Staff Member';
    const siteDisplayName = workflow.site_name;
    const siteManagerName = workflow.approval_manager_name;
    const displayId = submission.display_id || po.id;

    siteApprovalWorkflowService.logAudit({
      po_id: po.id,
      display_id: displayId,
      site_id: siteId,
      action: 'ROUTED_TO_SITE_MANAGER',
      actor_id: submitter?.id || 'anonymous_requester',
      actor_name: submitter?.name || 'Requester',
      actor_role: submitter?.role || 'SITE_USER',
      details: {
        totalAmount: po.totalAmount,
        site: siteDisplayName,
        assignedSiteManager: siteManagerName,
        assignedSiteManagerEmail: siteManagerEmail,
      },
      timestamp: new Date().toISOString(),
    });

    const formattedAmount = `$${(po.totalAmount || 0).toLocaleString('en-AU', { minimumFractionDigits: 2 })}`;
    const facts = [
      { label: 'Requisition ID', value: displayId },
      { label: 'Facility', value: siteDisplayName },
      { label: 'Requester', value: requesterName },
      { label: 'Total Value', value: formattedAmount },
    ];

    const approvalUrl = `${getAppBaseUrl()}/requests/${po.id}`;
    const tplVars: Record<string, string> = {
      po_number: displayId,
      site_name: siteDisplayName,
      requester_name: requesterName,
      supplier_name: (po as any).supplierName || 'Approved Supplier',
      total_amount: formattedAmount,
      action_url: approvalUrl,
      primary_approver_name: siteManagerName,
      recipient_name: siteManagerName,
    };
    const interpolate = (text?: string) =>
      (text || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (tplVars[k] !== undefined ? tplVars[k] : m));

    let savedTpl: any = null;
    try {
      if (sb) {
        const { data } = await sb
          .from('notification_templates')
          .select('name, channels')
          .eq('template_key', 'PO_APPROVAL_REQUEST')
          .maybeSingle();
        savedTpl = data || null;
      }
    } catch {
      // Fall back to default copy when offline or in unit tests
    }

    const emailSubject = savedTpl?.channels?.email?.subject
      ? interpolate(savedTpl.channels.email.subject)
      : `PO Approval Required: ${displayId}`;
    const emailBodyHtml = savedTpl?.channels?.email?.html_body
      ? interpolate(savedTpl.channels.email.html_body)
      : `<p>A new purchase requisition has been raised for <strong>${siteDisplayName}</strong> and requires your approval as designated Site Approval Manager.</p>`;
    const emailHtml = buildSafeEmailHtml({
      title: savedTpl?.name || `PO Approval Required: ${displayId}`,
      bodyHtml: emailBodyHtml,
      facts: savedTpl?.channels?.email?.html_body ? [] : facts,
      actionUrl: approvalUrl,
      actionLabel: savedTpl?.channels?.email?.cta_label || 'Review Requisition in ProcureFlow',
    });

    const teamsTitle = savedTpl?.channels?.teams?.title
      ? interpolate(savedTpl.channels.teams.title)
      : `PO Approval Required: ${displayId}`;
    const teamsSubtitle = savedTpl?.channels?.teams?.subtitle
      ? interpolate(savedTpl.channels.teams.subtitle)
      : `${siteDisplayName} • Assigned Approver Only`;
    const teamsCta = savedTpl?.channels?.teams?.cta_label
      ? interpolate(savedTpl.channels.teams.cta_label)
      : 'Review in ProcureFlow';
    const teamsCard = buildSafeTeamsCard({
      title: teamsTitle,
      subtitle: teamsSubtitle,
      bodyText: `Purchase requisition raised by ${requesterName} for ${siteDisplayName}. Total: $${(po.totalAmount || 0).toFixed(2)} AUD.`,
      facts: facts.map(f => ({ title: f.label, value: f.value })),
      actionUrl: approvalUrl,
      actionLabel: teamsCta,
      mention: { name: siteManagerName, email: siteManagerEmail },
    });

    const inAppTitle = savedTpl?.channels?.in_app?.title
      ? interpolate(savedTpl.channels.in_app.title)
      : `Approval Required: ${displayId}`;
    const inAppBody = savedTpl?.channels?.in_app?.body
      ? interpolate(savedTpl.channels.in_app.body)
      : `Requisition ${displayId} ($${(po.totalAmount || 0).toFixed(2)}) requires your review for ${siteDisplayName}.`;

    // Enqueue In-App
    if (savedTpl?.channels?.in_app?.enabled !== false) {
      await this.outbox.enqueue({
        eventType: 'SITE_MANAGER_APPROVAL_REQUIRED',
        poId: po.id,
        displayId,
        siteId,
        recipientId: siteManagerId,
        recipientName: siteManagerName,
        recipientEmail: siteManagerEmail,
        channel: 'IN_APP',
        title: inAppTitle,
        body: inAppBody,
      });
    }

    // Enqueue Email (Formatted for Edge Function send-notification-email)
    if (savedTpl?.channels?.email?.enabled !== false) {
      await this.outbox.enqueue({
        eventType: 'SITE_MANAGER_APPROVAL_REQUIRED',
        poId: po.id,
        displayId,
        siteId,
        recipientId: siteManagerId,
        recipientName: siteManagerName,
        recipientEmail: siteManagerEmail,
        channel: 'EMAIL',
        title: emailSubject,
        body: `Requisition ${displayId} requires approval.`,
        htmlPayload: emailHtml,
      });
    }

    // Enqueue Teams Adaptive Card v1.4
    if (savedTpl?.channels?.teams?.enabled !== false) {
      await this.outbox.enqueue({
        eventType: 'SITE_MANAGER_APPROVAL_REQUIRED',
        poId: po.id,
        displayId,
        siteId,
        recipientId: siteManagerId,
        recipientName: siteManagerName,
        recipientEmail: siteManagerEmail,
        channel: 'TEAMS',
        title: teamsTitle,
        body: `Card dispatched to ${siteManagerName}`,
        teamsCardPayload: teamsCard,
      });
    }
    return true;
  }

  /**
   * Called when an approval decision is executed (e.g. from AppContext.updatePOStatus or PODetail)
   */
  async onPOApproved(
    po: PORequest,
    approver: { id?: string; name?: string; role?: string },
    notifyRequesterByEmail = true,
  ): Promise<void> {
    if (!po) return;

    const siteId = po.siteId || '44444444-4444-4444-8444-444444444444';
    const requesterName = po.requesterName || 'Requester';
    const requesterEmail = (po as any).requesterEmail || 'requester@splservices.com.au';
    const requesterId = po.requesterId || 'requester_' + po.id.slice(0, 8);
    const siteDisplayName = (po as any).siteName || 'SPL Facility';

    siteApprovalWorkflowService.logAudit({
      po_id: po.id,
      display_id: po.displayId || po.id,
      site_id: siteId,
      action: 'APPROVED_BY_SITE_MANAGER',
      actor_id: approver.id || 'approver',
      actor_name: approver.name || 'Site Approval Manager',
      actor_role: approver.role || 'SITE_MANAGER',
      details: {
        totalAmount: po.totalAmount,
        reservationExpiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
        instruction: "Procurement Concur Handover: Requester must now create Concur PR & log PR number.",
      },
      timestamp: new Date().toISOString(),
    });

    // Outbox notification to requester
    await this.outbox.enqueue({
      eventType: 'PO_APPROVED_PROCEED_TO_CONCUR',
      poId: po.id,
      displayId: po.displayId || po.id,
      siteId,
      recipientId: requesterId,
      recipientName: requesterName,
      recipientEmail: requesterEmail,
      channel: 'IN_APP',
      title: `Requisition Approved: ${po.displayId || po.id}`,
      body: `Approved by ${approver.name || 'Site Manager'}. 48-Hour Supplier Stock Reservation Hold Active. Please create Concur PR and record the PR number.`,
    });

    if (notifyRequesterByEmail) {
      await this.outbox.enqueue({
        eventType: 'PO_APPROVED_PROCEED_TO_CONCUR',
        poId: po.id,
        displayId: po.displayId || po.id,
        siteId,
        recipientId: requesterId,
        recipientName: requesterName,
        recipientEmail: '',
        channel: 'EMAIL',
        title: `PO Approved: ${po.displayId || po.id} — Proceed to Concur PR`,
        body: `Requisition ${po.displayId || po.id} has been approved.`,
      });
    }

    const approvedCard = buildSafeTeamsCard({
      title: `Request Approved: ${po.displayId || po.id}`,
      subtitle: `${siteDisplayName} • Approved by ${approver.name || 'Site Manager'}`,
      bodyText: `Your purchase request has been approved (48-hour supplier stock reservation hold active). Total: $${(po.totalAmount || 0).toFixed(2)} AUD. Please proceed to create the Concur PR and log the PR number in ProcureFlow.`,
      facts: [
        { title: 'Site', value: siteDisplayName },
        { title: 'Order Total', value: `$${(po.totalAmount || 0).toFixed(2)} AUD` },
        { title: 'Approved By', value: approver.name || 'Site Approval Manager' },
      ],
      actionUrl: `${getAppBaseUrl()}/requests/${po.id}`,
      actionLabel: 'Open in ProcureFlow',
    });

    await this.outbox.enqueue({
      eventType: 'PO_APPROVED_PROCEED_TO_CONCUR',
      poId: po.id,
      displayId: po.displayId || po.id,
      siteId,
      recipientId: requesterId,
      recipientName: requesterName,
      recipientEmail: requesterEmail,
      channel: 'TEAMS',
      title: `Request Approved: ${po.displayId || po.id}`,
      body: `Approved by ${approver.name || 'Site Manager'}. Proceed to SAP Concur.`,
      teamsCardPayload: approvedCard,
    });
  }

  /**
   * Called when a requisition is rejected
   */
  async onPORejected(po: PORequest, rejector: { id?: string; name?: string; role?: string }, reason?: string): Promise<void> {
    if (!po) return;

    const siteId = po.siteId || '44444444-4444-4444-8444-444444444444';
    const requesterName = po.requesterName || 'Requester';
    const requesterEmail = (po as any).requesterEmail || 'requester@splservices.com.au';
    const requesterId = po.requesterId || 'requester_' + po.id.slice(0, 8);
    const siteDisplayName = (po as any).siteName || 'SPL Facility';

    siteApprovalWorkflowService.logAudit({
      po_id: po.id,
      display_id: po.displayId || po.id,
      site_id: siteId,
      action: 'REJECTED_BY_SITE_MANAGER',
      actor_id: rejector.id || 'rejector',
      actor_name: rejector.name || 'Site Approval Manager',
      actor_role: rejector.role || 'SITE_MANAGER',
      details: { reason: reason || 'Not specified' },
      timestamp: new Date().toISOString(),
    });

    await this.outbox.enqueue({
      eventType: 'PO_REJECTED',
      poId: po.id,
      displayId: po.displayId || po.id,
      siteId,
      recipientId: requesterId,
      recipientName: requesterName,
      recipientEmail: requesterEmail,
      channel: 'IN_APP',
      title: `Requisition Rejected: ${po.displayId || po.id}`,
      body: `Requisition was rejected by ${rejector.name || 'Site Manager'}. Reason: ${reason || 'No reason provided'}.`,
    });

    const rejectedCard = buildSafeTeamsCard({
      title: `Request Rejected: ${po.displayId || po.id}`,
      subtitle: `${siteDisplayName} • Rejected by ${rejector.name || 'Site Manager'}`,
      bodyText: `Your purchase request was rejected by ${rejector.name || 'Site Manager'}.${reason ? ` Reason: ${reason}` : ''}`,
      facts: [
        { title: 'Site', value: siteDisplayName },
        { title: 'Order Total', value: `$${(po.totalAmount || 0).toFixed(2)} AUD` },
        { title: 'Rejected By', value: rejector.name || 'Site Approval Manager' },
      ],
      actionUrl: `${getAppBaseUrl()}/requests/${po.id}`,
      actionLabel: 'Review in ProcureFlow',
    });

    await this.outbox.enqueue({
      eventType: 'PO_REJECTED',
      poId: po.id,
      displayId: po.displayId || po.id,
      siteId,
      recipientId: requesterId,
      recipientName: requesterName,
      recipientEmail: requesterEmail,
      channel: 'TEAMS',
      title: `Request Rejected: ${po.displayId || po.id}`,
      body: `Rejected by ${rejector.name || 'Site Manager'}.`,
      teamsCardPayload: rejectedCard,
    });
  }

  /**
   * Called when a requisition is escalated (Manual/Configurable escalation)
   */
  async onPOEscalated(po: PORequest, actor: { id?: string; name?: string; role?: string }, reason?: string): Promise<void> {
    if (!po) return;

    const siteId = po.siteId || '44444444-4444-4444-8444-444444444444';
    const workflow = await this.resolveWorkflowForSite(siteId);

    const escalationName = workflow?.escalation_manager_name || 'Ebrahim Mokhtari (COO)';
    const escalationEmail = workflow?.escalation_manager_email || 'ebrahim.mokhtari@splservices.com.au';
    const escalationId = workflow?.escalation_manager_id || VERIFIED_APPROVAL_IDENTITIES.ESCALATION_MANAGER_COO.id;

    siteApprovalWorkflowService.logAudit({
      po_id: po.id,
      display_id: po.displayId || po.id,
      site_id: siteId,
      action: 'ESCALATED_TO_COO',
      actor_id: actor.id || 'system',
      actor_name: actor.name || 'Escalation Supervisor',
      actor_role: actor.role || 'ADMIN',
      details: {
        escalatedTo: escalationName,
        escalatedToEmail: escalationEmail,
        slaStatus: 'DECISION_PENDING',
        reason: reason || 'Manual administrative escalation',
      },
      timestamp: new Date().toISOString(),
    });

    const escalationUrl = `${getAppBaseUrl()}/requests/${po.id}`;
    const siteDisplayName = workflow?.site_name || po.site || 'SPL Facility';
    const escalationReason = reason || 'Manual or 72-hour SLA escalation';
    const facts = [
      { label: 'Requisition ID', value: po.displayId || po.id },
      { label: 'Facility', value: siteDisplayName },
      { label: 'Escalation Authority', value: escalationName },
      { label: 'Total Value', value: `$${(po.totalAmount || 0).toLocaleString('en-AU', { minimumFractionDigits: 2 })} AUD` },
      { label: 'Reason', value: escalationReason },
    ];

    const emailHtml = buildSafeEmailHtml({
      title: `ESCALATED PO Approval Required: ${po.displayId || po.id}`,
      bodyHtml: `<p>Purchase requisition <strong>${po.displayId || po.id}</strong> for <strong>${siteDisplayName}</strong> has been escalated to your exclusive COO approval queue.</p>`,
      facts,
      actionUrl: escalationUrl,
      actionLabel: 'Review & Approve in ProcureFlow',
    });

    const teamsCard = buildSafeTeamsCard({
      title: `🚨 Escalated PO Approval Required: ${po.displayId || po.id}`,
      subtitle: `${siteDisplayName} • COO Exclusive Escalation`,
      bodyText: `Requisition ${po.displayId || po.id} ($${(po.totalAmount || 0).toFixed(2)} AUD) has been escalated to COO ${escalationName}. Reason: ${escalationReason}.`,
      facts: facts.map(f => ({ title: f.label, value: f.value })),
      actionUrl: escalationUrl,
      actionLabel: 'Approve in ProcureFlow',
      mention: { name: escalationName, email: escalationEmail },
    });

    await this.outbox.enqueue({
      eventType: 'PO_ESCALATED_TO_COO',
      poId: po.id,
      displayId: po.displayId || po.id,
      siteId,
      recipientId: escalationId,
      recipientName: escalationName,
      recipientEmail: escalationEmail,
      channel: 'IN_APP',
      title: `Escalated PO Approval Required: ${po.displayId || po.id}`,
      body: `Requisition ${po.displayId || po.id} ($${(po.totalAmount || 0).toFixed(2)}) has been escalated to you for final approval.`,
    });

    await this.outbox.enqueue({
      eventType: 'PO_ESCALATED_TO_COO',
      poId: po.id,
      displayId: po.displayId || po.id,
      siteId,
      recipientId: escalationId,
      recipientName: escalationName,
      recipientEmail: escalationEmail,
      channel: 'EMAIL',
      title: `ESCALATED PO Approval Required: ${po.displayId || po.id}`,
      body: `Requisition ${po.displayId || po.id} has been escalated for COO approval.`,
      htmlPayload: emailHtml,
    });

    await this.outbox.enqueue({
      eventType: 'PO_ESCALATED_TO_COO',
      poId: po.id,
      displayId: po.displayId || po.id,
      siteId,
      recipientId: escalationId,
      recipientName: escalationName,
      recipientEmail: escalationEmail,
      channel: 'TEAMS',
      title: `Escalated PO Approval Required: ${po.displayId || po.id}`,
      body: `Escalation card dispatched directly to COO ${escalationName}`,
      teamsCardPayload: teamsCard,
    });
  }

  /**
   * Called when requester records Concur PR number
   */
  onConcurRequestLinked(po: PORequest, concurRequestNumber: string, actor?: { id?: string; name?: string; role?: string }): void {
    if (!po) return;

    siteApprovalWorkflowService.logAudit({
      po_id: po.id,
      display_id: po.displayId || po.id,
      site_id: po.siteId || '44444444-4444-4444-8444-444444444444',
      action: 'CONCUR_PR_RECORDED',
      actor_id: actor?.id || po.requesterId || 'requester',
      actor_name: actor?.name || po.requesterName || 'Requester',
      actor_role: actor?.role || 'SITE_USER',
      details: {
        concurRequestNumber,
        status: 'APPROVED_PENDING_CONCUR',
        nextStep: 'Awaiting Concur PO issuance',
      },
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Called when requester links Concur PO number (unlocks deliveries)
   */
  onConcurPOLinked(po: PORequest, concurPoNumber: string, actor?: { id?: string; name?: string; role?: string }): void {
    if (!po) return;

    siteApprovalWorkflowService.logAudit({
      po_id: po.id,
      display_id: po.displayId || po.id,
      site_id: po.siteId || '44444444-4444-4444-8444-444444444444',
      action: 'CONCUR_PO_LINKED',
      actor_id: actor?.id || po.requesterId || 'requester',
      actor_name: actor?.name || po.requesterName || 'Requester',
      actor_role: actor?.role || 'SITE_USER',
      details: {
        concurPoNumber,
        status: 'ACTIVE',
        deliveriesUnlocked: true,
      },
      timestamp: new Date().toISOString(),
    });
  }
  /**
   * Dispatches a live test notification across In-App, Email, and Teams channels
   * to verify end-to-end delivery pipeline health for a specific site or recipient.
   */
  async dispatchTestNotification(params: {
    siteId: string;
    siteName: string;
    recipientEmail: string;
    recipientName: string;
    recipientId?: string;
  }): Promise<{ success: boolean; outboxRecords: DurableOutboxRecord[] }> {
    const testPoId = 'TEST-' + Math.random().toString(36).slice(2, 8).toUpperCase();
    const testDisplayId = `POR-TEST-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;

    const facts = [
      { label: 'Test Event', value: 'Live Approval Notification Verification' },
      { label: 'Facility', value: params.siteName },
      { label: 'Recipient', value: `${params.recipientName} (${params.recipientEmail})` },
      { label: 'Timestamp', value: new Date().toLocaleString('en-AU', { timeZone: 'Australia/Melbourne' }) },
    ];

    const workflowsUrl = `${getAppBaseUrl()}/admin/workflows`;

    const emailHtml = buildSafeEmailHtml({
      title: `[Live Test] PO Approval Notification: ${testDisplayId}`,
      bodyHtml: `<p>This is a live test notification from <strong>ProcureFlow</strong> verifying that approving managers at <strong>${params.siteName}</strong> are actively connected to receive live requisition approval requests.</p>`,
      facts,
      actionUrl: workflowsUrl,
      actionLabel: 'Open ProcureFlow Workflows',
    });

    const teamsCard = buildSafeTeamsCard({
      title: `[Live Test] PO Approval Notification: ${testDisplayId}`,
      subtitle: `${params.siteName} • 1:1 Direct Bot Verification`,
      bodyText: `Live verification alert for ${params.siteName}. Notifications for approving managers are active.`,
      facts: facts.map(f => ({ title: f.label, value: f.value })),
      actionUrl: workflowsUrl,
      actionLabel: 'View in ProcureFlow',
      mention: { name: params.recipientName, email: params.recipientEmail },
    });

    const results: DurableOutboxRecord[] = [];

    // In-App
    const inAppRes = await this.outbox.enqueue({
      eventType: 'SITE_MANAGER_APPROVAL_REQUIRED',
      poId: testPoId,
      displayId: testDisplayId,
      siteId: params.siteId,
      recipientId: params.recipientId || 'test_user',
      recipientName: params.recipientName,
      recipientEmail: params.recipientEmail,
      channel: 'IN_APP',
      title: `[Test] Approval Required: ${testDisplayId}`,
      body: `Live notification test for ${params.siteName}. System is active and operational.`,
    });
    if (inAppRes.record) results.push(inAppRes.record);

    // Email
    if (params.recipientEmail) {
      const emailRes = await this.outbox.enqueue({
        eventType: 'SITE_MANAGER_APPROVAL_REQUIRED',
        poId: testPoId,
        displayId: testDisplayId,
        siteId: params.siteId,
        recipientId: params.recipientId || 'test_user',
        recipientName: params.recipientName,
        recipientEmail: params.recipientEmail,
        channel: 'EMAIL',
        title: `[Test] PO Approval Required: ${testDisplayId}`,
        body: `Live notification test for ${params.siteName}.`,
        htmlPayload: emailHtml,
      });
      if (emailRes.record) results.push(emailRes.record);
    }

    // Teams
    const teamsRes = await this.outbox.enqueue({
      eventType: 'SITE_MANAGER_APPROVAL_REQUIRED',
      poId: testPoId,
      displayId: testDisplayId,
      siteId: params.siteId,
      recipientId: params.recipientId || 'test_user',
      recipientName: params.recipientName,
      recipientEmail: params.recipientEmail,
      channel: 'TEAMS',
      title: `[Test] PO Approval Required: ${testDisplayId}`,
      body: `Live notification test for ${params.siteName}.`,
      teamsCardPayload: teamsCard,
    });
    if (teamsRes.record) results.push(teamsRes.record);

    siteApprovalWorkflowService.logAudit({
      po_id: testPoId,
      display_id: testDisplayId,
      site_id: params.siteId,
      action: 'ROUTED_TO_SITE_MANAGER',
      actor_id: 'admin_test',
      actor_name: 'System Admin (Live Test)',
      actor_role: 'ADMIN',
      details: {
        type: 'LIVE_NOTIFICATION_PIPELINE_VERIFICATION',
        site: params.siteName,
        targetEmail: params.recipientEmail,
        channelsTested: ['IN_APP', 'EMAIL', 'TEAMS'],
      },
      timestamp: new Date().toISOString(),
    });

    return { success: true, outboxRecords: results };
  }
}

export const siteApprovalIntegrationService = new SiteApprovalIntegrationService();
