import React, { useState, useEffect, useMemo } from 'react';
import { 
  Building2, Clock, Shield, CheckCircle2, AlertTriangle, AlertCircle,
  User as UserIcon, Mail, MessageSquare, Bell, Edit2, Save, X, Search,
  Zap, RefreshCw, FileText, Send, Check, ExternalLink, Sliders
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useToast, ToastContainer } from './ToastNotification';
import PageHeader from './PageHeader';
import { 
  siteApprovalWorkflowService, 
  SiteApprovalWorkflow, 
  ApprovalNotificationRecord, 
  WorkflowAuditEntry
} from '../services/siteApprovalWorkflowService';
import { 
  siteApprovalIntegrationService, 
  NotificationDispatchMode,
  PoEscalationStageRoute
} from '../services/siteApprovalIntegrationService';

export const SiteApprovalWorkflowManager: React.FC = () => {
  const { currentUser, users, roles, isUserAdmin, hasPermission } = useApp();
  const { toasts, dismissToast, success, error, info } = useToast();

  const [activeTab, setActiveTab] = useState<'MATRIX' | 'AUDIT'>('MATRIX');
  const [workflows, setWorkflows] = useState<SiteApprovalWorkflow[]>([]);
  const [escalationRoutes, setEscalationRoutes] = useState<Record<string, PoEscalationStageRoute>>({});
  const [editingWorkflow, setEditingWorkflow] = useState<SiteApprovalWorkflow | null>(null);
  const [editingRoute, setEditingRoute] = useState<PoEscalationStageRoute | null>(null);
  const [isEditingModalOpen, setIsEditingModalOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [loadError, setLoadError] = useState('');

  // Live Notification Dispatch Mode
  const [dispatchMode, setDispatchMode] = useState<NotificationDispatchMode>(() => 
    siteApprovalIntegrationService.getDispatchMode()
  );
  const [isSendingTestAlert, setIsSendingTestAlert] = useState(false);
  const [testSiteId, setTestSiteId] = useState<string>('44444444-4444-4444-8444-444444444444');

  // Logs
  const [notificationLogs, setNotificationLogs] = useState<ApprovalNotificationRecord[]>([]);
  const [auditLogs, setAuditLogs] = useState<WorkflowAuditEntry[]>([]);

  // Permissions
  const canManageWorkflows = useMemo(() => {
    if (!currentUser) return false;
    return (
      currentUser.role === 'ADMIN' || 
      (typeof isUserAdmin === 'function' && isUserAdmin()) || 
      hasPermission('manage_workflows') || 
      hasPermission('manage_lifecycle_triggers')
    );
  }, [currentUser, hasPermission, isUserAdmin]);

  const primaryRole = currentUser?.realRole ?? currentUser?.role;
  const canEditSiteWorkflow = currentUser?.status === 'APPROVED'
    && (primaryRole === 'ADMIN' || primaryRole === 'admin');
  const editingSiteId = editingWorkflow?.site_id;
  const eligibleApprovers = useMemo(() => users.filter(user =>
    user.status === 'APPROVED'
    && Boolean(editingSiteId && user.siteIds.includes(editingSiteId))
    && Boolean(user.name.trim() && user.email.trim())
    && roles.some(role =>
      (role.id === (user.realRole ?? user.role) || user.roleIds?.includes(role.id))
      && role.permissions.includes('approve_requests')
    )
  ), [users, roles, editingSiteId]);
  const selectedApprover = eligibleApprovers.find(user => user.id === editingWorkflow?.approval_manager_id);
  const selectedIntermediateApprover = eligibleApprovers.find(user => user.id === editingRoute?.intermediate_approver_id);
  const selectedFinalApprover = eligibleApprovers.find(user => user.id === editingRoute?.final_approver_id);

  const escalationValidationError = useMemo(() => {
    if (!editingWorkflow || !editingRoute) return '';
    if (!editingRoute.intermediate_approver_id) return 'Please select a 48-hour intermediate escalation approver.';
    if (!editingRoute.final_approver_id) return 'Please select a 72-hour final escalation approver.';
    if (editingRoute.intermediate_approver_id === editingRoute.final_approver_id) {
      return '48-hour intermediate approver and 72-hour final approver must be different users.';
    }
    if (editingRoute.intermediate_approver_id === editingWorkflow.approval_manager_id) {
      return '48-hour intermediate approver must be different from the Site Approval Manager.';
    }
    if (editingRoute.final_approver_id === editingWorkflow.approval_manager_id) {
      return '72-hour final approver must be different from the Site Approval Manager.';
    }
    return '';
  }, [editingWorkflow, editingRoute]);

  const userById = useMemo(() => {
    const map = new Map<string, (typeof users)[number]>();
    for (const u of users) map.set(u.id, u);
    return map;
  }, [users]);

  const activeEscalationCount = useMemo(
    () => workflows.filter(wf => escalationRoutes[wf.site_id]?.enabled).length,
    [workflows, escalationRoutes]
  );

  useEffect(() => {
    setIsEditingModalOpen(false);
    setEditingWorkflow(null);
    setEditingRoute(null);
    loadData();
  }, [currentUser?.id]);

  const loadData = async () => {
    setIsLoading(true);
    setLoadError('');
    setNotificationLogs(siteApprovalWorkflowService.getNotificationLogs());
    setAuditLogs(siteApprovalWorkflowService.getAuditLogs());
    setDispatchMode(siteApprovalIntegrationService.getDispatchMode());
    try {
      const [loadedWorkflows, loadedRoutes] = await Promise.all([
        siteApprovalIntegrationService.getPersistedWorkflows(),
        siteApprovalIntegrationService.getPersistedEscalationRoutes().catch(() => [] as PoEscalationStageRoute[]),
      ]);
      setWorkflows(loadedWorkflows);
      const routeMap: Record<string, PoEscalationStageRoute> = {};
      for (const route of loadedRoutes) routeMap[route.site_id] = route;
      setEscalationRoutes(routeMap);
    } catch {
      setWorkflows([]);
      setEscalationRoutes({});
      setLoadError('Could not load saved site workflows. Try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleToggleDispatchMode = () => {
    if (!canManageWorkflows) {
      error('Unauthorized: You require System Admin or manage_workflows permission.');
      return;
    }
    const nextMode: NotificationDispatchMode = dispatchMode === 'LIVE' ? 'PREVIEW' : 'LIVE';
    siteApprovalIntegrationService.setDispatchMode(nextMode);
    setDispatchMode(nextMode);
    if (nextMode === 'LIVE') {
      success('Live Notification Dispatch Activated: Approvers will receive automated In-App, Email, and Teams alerts.');
    } else {
      info('Preview Mode Activated: Notifications will be generated and logged to outbox without sending live emails or Teams webhooks.');
    }
  };

  const handleSendTestNotification = async () => {
    if (!currentUser?.email) {
      error('User email not found. Please log in with a valid account.');
      return;
    }
    setIsSendingTestAlert(true);
    try {
      const targetWorkflow = workflows.find(w => w.site_id === testSiteId) || workflows[0];
      const res = await siteApprovalIntegrationService.dispatchTestNotification({
        siteId: targetWorkflow?.site_id || testSiteId,
        siteName: targetWorkflow?.site_name || 'SPL Melbourne',
        recipientEmail: currentUser.email,
        recipientName: currentUser.name || 'Current User',
        recipientId: currentUser.id,
      });
      if (res.success) {
        success(`Test notification sent successfully to ${currentUser.email} for ${targetWorkflow?.site_name || 'facility'}!`);
        await loadData();
      }
    } catch (err: any) {
      error(`Failed to dispatch test notification: ${err?.message || 'Network error'}`);
    } finally {
      setIsSendingTestAlert(false);
    }
  };

  const handleOpenEditModal = (siteId: string) => {
    const workflow = workflows.find(row => row.site_id === siteId);
    if (!workflow || !canEditSiteWorkflow) return;
    const existingRoute = escalationRoutes[siteId];
    setEditingWorkflow(workflow);
    setEditingRoute(
      existingRoute
        ? { ...existingRoute }
        : {
            site_id: siteId,
            intermediate_approver_id: '',
            final_approver_id: workflow.escalation_manager_id || '',
            enabled: true,
            enabled_at: null,
          }
    );
    setIsEditingModalOpen(true);
  };

  const handleSaveModal = async () => {
    if (!editingWorkflow || !selectedApprover || !currentUser || !canEditSiteWorkflow || isSaving) return;
    if (editingRoute && escalationValidationError) {
      error(escalationValidationError);
      return;
    }

    setIsSaving(true);
    try {
      const original = workflows.find(w => w.site_id === editingWorkflow.site_id);
      const primaryChanged = !original || original.approval_manager_id !== editingWorkflow.approval_manager_id;
      let latestWorkflows = workflows;
      if (primaryChanged) {
        latestWorkflows = await siteApprovalIntegrationService.savePersistedWorkflow(editingWorkflow, currentUser.name);
      }

      if (editingRoute && editingRoute.intermediate_approver_id && editingRoute.final_approver_id) {
        const savedRoute = await siteApprovalIntegrationService.savePersistedEscalationRoute({
          siteId: editingWorkflow.site_id,
          intermediateApproverId: editingRoute.intermediate_approver_id,
          finalApproverId: editingRoute.final_approver_id,
          enabled: editingRoute.enabled,
        });
        setEscalationRoutes(prev => ({ ...prev, [savedRoute.site_id]: savedRoute }));
        latestWorkflows = await siteApprovalIntegrationService.getPersistedWorkflows();
      }

      setWorkflows(latestWorkflows);
      setIsEditingModalOpen(false);
      success('Approval & 48h/72h escalation workflow for ' + editingWorkflow.site_name + ' saved and persisted.');
    } catch (err) {
      error(err instanceof Error ? err.message : 'Could not save the site approval workflow.');
    } finally {
      setIsSaving(false);
    }
  };

  const filteredWorkflows = useMemo(() => {
    if (!searchQuery.trim()) return workflows;
    const q = searchQuery.toLowerCase();
    return workflows.filter(w => {
      const route = escalationRoutes[w.site_id];
      const intUser = route ? userById.get(route.intermediate_approver_id) : undefined;
      const finUser = route ? userById.get(route.final_approver_id) : undefined;
      return (
        w.site_name.toLowerCase().includes(q) ||
        w.approval_manager_name.toLowerCase().includes(q) ||
        w.approval_manager_email.toLowerCase().includes(q) ||
        w.escalation_manager_name.toLowerCase().includes(q) ||
        (intUser?.name.toLowerCase().includes(q) ?? false) ||
        (intUser?.email.toLowerCase().includes(q) ?? false) ||
        (finUser?.name.toLowerCase().includes(q) ?? false)
      );
    });
  }, [workflows, searchQuery, escalationRoutes, userById]);

  return (
    <div className="space-y-6 animate-fade-in pb-12">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-2xl bg-sky-50 dark:bg-sky-500/10 border border-sky-200 dark:border-sky-500/20 text-sky-600 dark:text-sky-400">
            <Building2 size={22} />
          </div>
          <div>
            <h1 className="text-xl font-black text-gray-900 dark:text-white tracking-tight">
              Site Approval Workflows & Notifications
            </h1>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
              Designated facility approvers, automated In-App, Teams Bot &amp; Email (Procurement@splservices.com.au) notifications, and 48h/72h staged escalation management across all 11 SPL facilities.
            </p>
          </div>
        </div>
      </div>

      {/* ── LIVE NOTIFICATION DISPATCH CONTROL BAR ──────────────────────────────── */}
      <div className="rounded-2xl p-5 border shadow-sm transition-all bg-gradient-to-r from-sky-500/10 via-white to-blue-500/10 dark:from-sky-950/30 dark:via-nocturne dark:to-blue-950/30 border-sky-300 dark:border-sky-800/60">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3.5">
            <div className={`p-3 rounded-xl flex items-center justify-center shrink-0 ${
              dispatchMode === 'LIVE'
                ? 'bg-emerald-500 text-white shadow-md shadow-emerald-500/20'
                : 'bg-amber-500 text-white shadow-md shadow-amber-500/20'
            }`}>
              <Zap size={20} className={dispatchMode === 'LIVE' ? 'animate-pulse' : ''} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-black tracking-wide uppercase ${
                  dispatchMode === 'LIVE'
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-700'
                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-300 dark:border-amber-700'
                }`}>
                  <span className={`w-2 h-2 rounded-full ${dispatchMode === 'LIVE' ? 'bg-emerald-500 animate-ping' : 'bg-amber-500'}`} />
                  {dispatchMode === 'LIVE' ? 'Live Notifications: Active' : 'Preview Mode Active'}
                </span>
                <span className="text-xs text-gray-500 dark:text-gray-400 font-medium">
                  {workflows.length} Facilities Configured
                </span>
              </div>
              <p className="text-xs text-gray-700 dark:text-gray-300 mt-1 leading-relaxed">
                {dispatchMode === 'LIVE'
                  ? 'Approving Site Managers automatically receive live In-App alerts, Microsoft Graph emails, and Teams Adaptive Cards when staff raise requests.'
                  : 'Notifications are logged to the durable outbox without sending external emails or Teams webhooks.'}
              </p>
            </div>
          </div>

          {/* Quick Actions */}
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={handleToggleDispatchMode}
              disabled={!canManageWorkflows}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition-all shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                dispatchMode === 'LIVE'
                  ? 'bg-white dark:bg-white/10 hover:bg-gray-100 dark:hover:bg-white/15 text-gray-700 dark:text-gray-200 border border-gray-300 dark:border-white/10'
                  : 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-emerald-500/20'
              }`}
              title={canManageWorkflows ? 'Toggle Live / Preview dispatch mode' : 'Requires admin permission'}
            >
              <Sliders size={14} />
              <span>{dispatchMode === 'LIVE' ? 'Switch to Preview Mode' : 'Turn On Live Dispatch'}</span>
            </button>

            <button
              type="button"
              onClick={handleSendTestNotification}
              disabled={isSendingTestAlert}
              className="px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold transition-all shadow-sm shadow-sky-500/20 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {isSendingTestAlert ? (
                <>
                  <RefreshCw size={14} className="animate-spin" />
                  <span>Sending Alert...</span>
                </>
              ) : (
                <>
                  <Send size={14} />
                  <span>Send Test Alert</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* ── TOP TABS: ROUTING MATRIX vs AUDIT ────────────────────────────────────── */}
      <div className="flex border-b border-gray-200 dark:border-white/10 gap-2">
        <button
          type="button"
          onClick={() => setActiveTab('MATRIX')}
          className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold border-b-2 transition-all ${
            activeTab === 'MATRIX'
              ? 'border-sky-600 text-sky-600 dark:border-sky-400 dark:text-sky-400'
              : 'border-transparent text-gray-500 hover:text-gray-900 dark:hover:text-white'
          }`}
        >
          <Building2 size={15} />
          <span>Facility Approvers ({workflows.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('AUDIT')}
          className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold border-b-2 transition-all ${
            activeTab === 'AUDIT'
              ? 'border-sky-600 text-sky-600 dark:border-sky-400 dark:text-sky-400'
              : 'border-transparent text-gray-500 hover:text-gray-900 dark:hover:text-white'
          }`}
        >
          <FileText size={15} />
          <span>Audit Trail & Notification Telemetry</span>
          <span className="px-1.5 py-0.5 rounded-full text-[10px] font-black bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-300">
            {auditLogs.length}
          </span>
        </button>
      </div>

      {/* ── TAB 1: FACILITY ROUTING MATRIX ───────────────────────────────────────── */}
      {activeTab === 'MATRIX' && (
        <div className="space-y-4">
          {/* Search bar & summary */}
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
            <div className="relative w-full sm:w-80">
              <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                placeholder="Search facility, manager, or email..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-3 py-2 text-xs rounded-xl bg-white dark:bg-surface border border-gray-200 dark:border-white/10 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-500"
              />
            </div>
            <div className="flex items-center gap-3 text-xs text-gray-500 dark:text-gray-400">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <span>{workflows.length} configured sites</span>
              </span>
              <span className="text-gray-300 dark:text-gray-600">•</span>
              <span className="flex items-center gap-1.5">
                <Clock size={13} className="text-sky-500" />
                <span>48h Intermediate → 72h Final Escalation ({activeEscalationCount}/{workflows.length} active)</span>
              </span>
            </div>
          </div>

          {loadError && (
            <div role="alert" className="flex items-center gap-3 text-xs text-red-600 dark:text-red-400">
              <span>{loadError}</span>
              <button type="button" className="font-semibold underline" onClick={loadData}>Retry</button>
            </div>
          )}
          {isLoading && <p role="status" className="text-xs text-gray-500">Loading site workflows…</p>}

          {/* Facility Cards Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {filteredWorkflows.map(wf => {
              const route = escalationRoutes[wf.site_id];
              const intermediateUser = route ? userById.get(route.intermediate_approver_id) : undefined;
              const finalUser = route ? userById.get(route.final_approver_id) : undefined;
              const isStagedActive = Boolean(route?.enabled);
              const initials = wf.approval_manager_name
                .split(' ')
                .map(n => n[0])
                .join('')
                .toUpperCase()
                .slice(0, 2) || 'SM';

              return (
                <div
                  key={wf.site_id}
                  className={`rounded-2xl p-5 border transition-all space-y-4 shadow-sm hover:shadow-md ${
                    isStagedActive
                      ? 'bg-gradient-to-b from-sky-50/40 to-white dark:from-sky-950/15 dark:to-nocturne border-sky-200 dark:border-sky-500/30'
                      : 'bg-white dark:bg-nocturne border-gray-200 dark:border-white/10'
                  }`}
                >
                  {/* Facility Title & Header */}
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-black text-gray-900 dark:text-white">{wf.site_name}</h3>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                            isStagedActive
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300'
                          }`}
                        >
                          {isStagedActive ? '48h/72h Active' : 'Escalation Paused'}
                        </span>
                      </div>
                      <p className="text-[11px] text-gray-500 dark:text-gray-400 font-mono mt-0.5">
                        {wf.site_id.slice(0, 8)}...
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleOpenEditModal(wf.site_id)}
                      disabled={!canEditSiteWorkflow || isLoading}
                      className="p-1.5 rounded-lg text-gray-400 hover:text-sky-600 hover:bg-sky-50 dark:hover:bg-white/5 transition-colors cursor-pointer disabled:opacity-40"
                      title={canEditSiteWorkflow ? 'Edit Approvers & Escalation' : 'Requires admin permission'}
                    >
                      <Edit2 size={14} />
                    </button>
                  </div>

                  {/* Primary Approver */}
                  <div className="p-3 rounded-xl bg-gray-50/70 dark:bg-white/5 border border-gray-100 dark:border-white/5 space-y-1.5">
                    <div className="flex items-center justify-between text-[10px] font-black uppercase text-gray-500 dark:text-gray-400">
                      <span>Designated Approving Manager</span>
                      {wf.approval_manager_entra_id && (
                        <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                          <CheckCircle2 size={11} /> Entra Verified
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-full bg-sky-600 text-white font-bold flex items-center justify-center text-xs shrink-0">
                        {initials}
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-bold text-gray-900 dark:text-white truncate">
                          {wf.approval_manager_name || 'Unassigned'}
                        </p>
                        <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
                          {wf.approval_manager_email || 'No email specified'}
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Staged Escalation & SLA */}
                  <div className="pt-2 border-t border-gray-100 dark:border-white/5 space-y-2 text-xs">
                    <div className="flex items-center justify-between text-[11px] gap-2">
                      <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300 font-bold shrink-0">
                        <Clock size={11} /> 48h Escalation:
                      </span>
                      <span className="font-semibold text-gray-900 dark:text-white truncate max-w-[165px]" title={intermediateUser?.email || ''}>
                        {intermediateUser?.name || 'Not assigned'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] gap-2">
                      <span className="inline-flex items-center gap-1 text-sky-700 dark:text-sky-300 font-bold shrink-0">
                        <Clock size={11} /> 72h Final:
                      </span>
                      <span className="font-semibold text-gray-900 dark:text-white truncate max-w-[165px]" title={finalUser?.email || wf.escalation_manager_email}>
                        {finalUser?.name || wf.escalation_manager_name || 'Ebrahim Mokhtari (COO)'}
                      </span>
                    </div>
                  </div>

                  {/* Notification Channels Active */}
                  <div className="pt-2 border-t border-gray-100 dark:border-white/5 flex items-center justify-between text-[10px]">
                    <span className="text-gray-400 dark:text-gray-500 uppercase tracking-wider font-bold">Channels</span>
                    <div className="flex items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 font-bold">
                        <Bell size={10} /> In-App
                      </span>
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 dark:bg-purple-950/40 dark:text-purple-300 font-bold">
                        <MessageSquare size={10} /> Teams Bot
                      </span>
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300 font-bold"
                        title="Email alerts sent via Procurement@splservices.com.au"
                      >
                        <Mail size={10} /> Email
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {filteredWorkflows.length === 0 && (
            <div className="p-8 text-center rounded-2xl border border-dashed border-gray-300 dark:border-white/10 text-gray-500 text-xs">
              No facility workflows match "{searchQuery}".
            </div>
          )}
        </div>
      )}

      {/* ── TAB 2: AUDIT TRAIL ───────────────────────────────────────────────────── */}
      {activeTab === 'AUDIT' && (
        <div className="rounded-2xl bg-white dark:bg-nocturne border border-gray-200 dark:border-white/10 overflow-hidden shadow-sm space-y-4 p-5">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-black text-gray-900 dark:text-white">Workflow & Telemetry Audit Trail</h3>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                Real-time log of purchase requisition routing events, manager decisions, and notification dispatches.
              </p>
            </div>
            <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300">
              {auditLogs.length} Events Recorded
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead>
                <tr className="border-b border-gray-100 dark:border-white/10 text-gray-400 dark:text-gray-500 uppercase tracking-wider text-[10px]">
                  <th className="py-2.5 px-3">Timestamp</th>
                  <th className="py-2.5 px-3">PO / Requisition</th>
                  <th className="py-2.5 px-3">Action</th>
                  <th className="py-2.5 px-3">Actor</th>
                  <th className="py-2.5 px-3">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                {auditLogs.map((log, idx) => (
                  <tr key={idx} className="hover:bg-gray-50/50 dark:hover:bg-white/5 transition-colors">
                    <td className="py-2.5 px-3 font-mono text-[11px] text-gray-500 whitespace-nowrap">
                      {new Date(log.timestamp).toLocaleString('en-AU', { 
                        day: '2-digit', 
                        month: 'short', 
                        hour: '2-digit', 
                        minute: '2-digit', 
                        second: '2-digit' 
                      })}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-bold text-gray-900 dark:text-white">
                      {log.display_id || log.po_id}
                    </td>
                    <td className="py-2.5 px-3">
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300">
                        {log.action}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-gray-700 dark:text-gray-300 font-medium">
                      {log.actor_name}
                      <span className="text-gray-400 text-[10px] block">({log.actor_role})</span>
                    </td>
                    <td className="py-2.5 px-3 text-gray-500 dark:text-gray-400 font-mono text-[11px]">
                      {JSON.stringify(log.details)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {auditLogs.length === 0 && (
            <p className="text-center py-8 text-xs text-gray-400">No workflow events recorded yet.</p>
          )}
        </div>
      )}

      {/* ── EDIT FACILITY APPROVER MODAL ─────────────────────────────────────────── */}
      {isEditingModalOpen && editingWorkflow && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white dark:bg-nocturne rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-gray-200 dark:border-white/10 space-y-4">
            <div className="flex items-center justify-between border-b border-gray-100 dark:border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-sky-50 dark:bg-sky-900/30 text-sky-600 dark:text-sky-400 flex items-center justify-center">
                  <Building2 size={16} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                    Edit Workflow: {editingWorkflow.site_name}
                  </h3>
                  <p className="text-[11px] text-gray-500">Configure primary (0h), 48h intermediate, and 72h final escalation approvers</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsEditingModalOpen(false)}
                disabled={isSaving}
                className="p-1 text-gray-400 hover:text-gray-600 dark:hover:text-white rounded-lg"
              >
                <X size={16} />
              </button>
            </div>

            <div className="space-y-3.5 text-xs">
              <div>
                <label htmlFor="site-approval-manager" className="block text-[11px] font-bold text-gray-700 dark:text-gray-300 uppercase mb-1">
                  Site Approval Manager (0h Primary)
                </label>
                <select
                  id="site-approval-manager"
                  disabled={isSaving}
                  value={editingWorkflow.approval_manager_id}
                  onChange={event => {
                    const approver = eligibleApprovers.find(user => user.id === event.target.value);
                    if (!approver) return;
                    setEditingWorkflow({
                      ...editingWorkflow,
                      approval_manager_id: approver.id,
                      approval_manager_name: approver.name,
                      approval_manager_email: approver.email,
                    });
                  }}
                  className="w-full bg-gray-50 dark:bg-surface border border-gray-200 dark:border-white/10 rounded-xl p-2.5 text-xs text-gray-900 dark:text-white font-medium"
                >
                  {!selectedApprover && (
                    <option value={editingWorkflow.approval_manager_id} disabled>
                      {editingWorkflow.approval_manager_name || 'Select an eligible approval manager'}
                    </option>
                  )}
                  {eligibleApprovers.map(approver => (
                    <option key={approver.id} value={approver.id}>{approver.name} ({approver.email})</option>
                  ))}
                </select>
                {!eligibleApprovers.length && (
                  <p className="mt-1 text-gray-500">No eligible approvers are available for this site.</p>
                )}
              </div>

              {editingRoute && (
                <>
                  <div>
                    <label htmlFor="site-intermediate-approver" className="block text-[11px] font-bold text-amber-700 dark:text-amber-300 uppercase mb-1">
                      48h Intermediate Escalation Approver
                    </label>
                    <select
                      id="site-intermediate-approver"
                      disabled={isSaving}
                      value={editingRoute.intermediate_approver_id}
                      onChange={event => {
                        setEditingRoute({ ...editingRoute, intermediate_approver_id: event.target.value });
                      }}
                      className="w-full bg-gray-50 dark:bg-surface border border-gray-200 dark:border-white/10 rounded-xl p-2.5 text-xs text-gray-900 dark:text-white font-medium"
                    >
                      {!selectedIntermediateApprover && (
                        <option value={editingRoute.intermediate_approver_id} disabled>
                          {userById.get(editingRoute.intermediate_approver_id)?.name || 'Select a 48h escalation approver'}
                        </option>
                      )}
                      {eligibleApprovers.map(approver => (
                        <option key={approver.id} value={approver.id}>{approver.name} ({approver.email})</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="site-final-approver" className="block text-[11px] font-bold text-sky-700 dark:text-sky-300 uppercase mb-1">
                      72h Final Escalation Approver
                    </label>
                    <select
                      id="site-final-approver"
                      disabled={isSaving}
                      value={editingRoute.final_approver_id}
                      onChange={event => {
                        setEditingRoute({ ...editingRoute, final_approver_id: event.target.value });
                      }}
                      className="w-full bg-gray-50 dark:bg-surface border border-gray-200 dark:border-white/10 rounded-xl p-2.5 text-xs text-gray-900 dark:text-white font-medium"
                    >
                      {!selectedFinalApprover && (
                        <option value={editingRoute.final_approver_id} disabled>
                          {userById.get(editingRoute.final_approver_id)?.name || editingWorkflow.escalation_manager_name || 'Select a 72h final approver'}
                        </option>
                      )}
                      {eligibleApprovers.map(approver => (
                        <option key={approver.id} value={approver.id}>{approver.name} ({approver.email})</option>
                      ))}
                    </select>
                  </div>

                  <div className="p-3 rounded-xl bg-gray-50 dark:bg-white/5 border border-gray-200 dark:border-white/10 flex items-start gap-2.5">
                    <input
                      id="site-staged-escalation-enabled"
                      type="checkbox"
                      disabled={isSaving}
                      checked={editingRoute.enabled}
                      onChange={event => setEditingRoute({ ...editingRoute, enabled: event.target.checked })}
                      className="mt-0.5 h-4 w-4 rounded border-gray-300 text-sky-600 focus:ring-sky-500 cursor-pointer"
                    />
                    <label htmlFor="site-staged-escalation-enabled" className="cursor-pointer">
                      <span className="block text-xs font-bold text-gray-900 dark:text-white">
                        Enable 48h / 72h Automatic Escalation (In-App + Teams Bot + Email)
                      </span>
                      <span className="block text-[11px] text-gray-500 dark:text-gray-400 mt-0.5">
                        Only new purchase requests submitted after activation are enrolled (no backlog replay).
                      </span>
                    </label>
                  </div>

                  {escalationValidationError && (
                    <div role="alert" className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800/40 text-red-700 dark:text-red-300 text-[11px] font-medium flex items-center gap-2">
                      <AlertCircle size={14} className="shrink-0" />
                      <span>{escalationValidationError}</span>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="flex items-center justify-end pt-3 border-t border-gray-100 dark:border-white/10 gap-2">
              <button
                type="button"
                onClick={() => setIsEditingModalOpen(false)}
                disabled={isSaving}
                className="px-4 py-2 rounded-xl text-xs font-semibold text-gray-500 hover:text-gray-700 dark:hover:text-white transition-all cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveModal}
                disabled={!selectedApprover || !canEditSiteWorkflow || isSaving || Boolean(editingRoute && escalationValidationError)}
                className="disabled:opacity-50 px-4 py-2 bg-sky-600 hover:bg-sky-700 text-white rounded-xl text-xs font-bold shadow-md shadow-sky-500/20 transition-all cursor-pointer flex items-center gap-1.5"
              >
                <Save size={13} />
                <span>{isSaving ? 'Saving…' : 'Save Workflow'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Toast Notification Container */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};

export default SiteApprovalWorkflowManager;
