import type { PORequest, POStatus, User } from '../types.ts';

export interface RequestApprovalRoute {
  site_id: string;
  approval_manager_id: string | null;
  approval_manager_name: string | null;
  escalation_manager_id: string | null;
  escalation_manager_name: string | null;
}

type Directory = ReadonlyMap<string, Pick<User, 'name'>>;

type Ownership = { kind: 'assigned' | 'queue' | 'empty' | 'unknown'; labels: string[] };

const operationalQueues: Partial<Record<POStatus, string>> = {
  APPROVED_PENDING_CONCUR_REQUEST: 'Concur request entry',
  APPROVED_PENDING_CONCUR: 'Concur PO entry',
  ACTIVE: 'Receiving',
  RECEIVED: 'Receiving / reconciliation',
  VARIANCE_PENDING: 'Variance review',
};

export function requestApprovalNeedsRoute(po: PORequest): boolean {
  return po.status === 'ESCALATED' || (po.status === 'PENDING_APPROVAL' && !po.approvalEscalationStage);
}

export function getRequestOwnership(
  po: Pick<PORequest, 'status' | 'routingAssignedApproverId' | 'approvalEscalationStage' | 'approvalEscalationAssigneeName' | 'requesterId'>,
  users: Directory,
  route: RequestApprovalRoute | null | undefined,
): Ownership {
  const queue = operationalQueues[po.status];
  if (queue) return { kind: 'queue', labels: [queue] };
  if (po.status === 'DRAFT') return { kind: 'empty', labels: ['Not submitted'] };
  if (po.status !== 'PENDING_APPROVAL' && po.status !== 'ESCALATED') {
    return { kind: 'empty', labels: ['No action'] };
  }

  const labels = new Map<string, string>();
  const addAssignee = (id: string | null | undefined, configuredName?: string | null) => {
    if (!id || id === po.requesterId || labels.has(id)) return;
    labels.set(id, users.get(id)?.name?.trim() || configuredName?.trim() || 'Assigned approver');
  };

  const addConfiguredAssignee = (id: string | null, name: string | null) => {
    if (id) {
      addAssignee(id, name);
    } else if (name?.trim()) {
      labels.set('configured-approver', name.trim());
    }
  };

  if (po.approvalEscalationStage) {
    const isFinal = po.approvalEscalationStage === 'FINAL';
    const configuredName = isFinal && po.routingAssignedApproverId === route?.escalation_manager_id
      ? route?.escalation_manager_name
      : null;
    addAssignee(po.routingAssignedApproverId, po.approvalEscalationAssigneeName || configuredName);
  } else if (route === undefined) {
    return { kind: 'unknown', labels: ['Assignment unavailable'] };
  } else if (route && po.status === 'ESCALATED') {
    addConfiguredAssignee(route.escalation_manager_id, route.escalation_manager_name);
  } else if (route) {
    addConfiguredAssignee(route.approval_manager_id, route.approval_manager_name);
    const delegateName = po.routingAssignedApproverId === route.escalation_manager_id
      ? route.escalation_manager_name
      : null;
    addAssignee(po.routingAssignedApproverId, delegateName);
  }

  return labels.size
    ? { kind: 'assigned', labels: [...labels.values()] }
    : { kind: 'empty', labels: ['Unassigned'] };
}
