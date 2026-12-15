-- 20261215140000_seed_escalation_notification_templates.sql
-- Seeds live 48h Intermediate Escalation and 72h Final Executive Escalation
-- templates into public.notification_templates and ensures PO_APPROVAL_REQUEST
-- uses the polished inline ProcureFlow logo header bar so Admin edits in
-- Workflows & Notifications -> Notification Templates directly control live
-- Email, Microsoft Teams Bot, and In-App notifications.

INSERT INTO public.notification_templates (
  template_key,
  name,
  description,
  event_type,
  category,
  channels,
  variables,
  is_system
) VALUES
(
  'PO_ESCALATED_48H_INTERMEDIATE',
  'PO Approval Escalation (48h)',
  'Dispatched to the 48-hour intermediate escalation approver when a purchase order remains pending past 48 hours',
  'PO_ESCALATED_48H_INTERMEDIATE',
  'APPROVAL',
  jsonb_build_object(
    'email', jsonb_build_object(
      'enabled', true,
      'subject', '48H ESCALATION: Purchase Order Approval Required — {{po_number}} ({{site_name}})',
      'cta_label', 'Review & Approve in ProcureFlow',
      'html_body', '<p style="margin-top:0;">Dear {{recipient_name}},</p><p>Purchase Order <strong>{{po_number}}</strong> for <strong>{{site_name}}</strong> ({{total_amount}}) has been awaiting <strong>{{primary_approver_name}}</strong>''s approval for over <strong>48 hours</strong> and has been escalated to you for intermediate approval (72h final escalation: {{final_approver_name}}).</p><table style="width:100%;border-collapse:collapse;margin:18px 0;background:#f8fafc;border-radius:8px;overflow:hidden;border:1px solid #e2e8f0;"><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">PO Reference</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{po_number}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Facility</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{site_name}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Requester</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{requester_name}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Total Value</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{total_amount}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Primary Approver</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{primary_approver_name}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;">Escalation Stage</td><td style="padding:8px 12px;font-weight:700;color:#d97706;">48-Hour Intermediate Escalation</td></tr></table><div style="margin:24px 0 8px;"><a href="{{action_url}}" style="display:inline-block;background:#0284c7;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">Review &amp; Approve in ProcureFlow</a></div>'
    ),
    'teams', jsonb_build_object(
      'enabled', true,
      'color', 'D97706',
      'title', '48h Escalation Approval Required: {{po_number}}',
      'subtitle', '{{site_name}} • 48h Intermediate Escalation • ProcureFlow Approvals',
      'cta_label', 'Review & Approve in ProcureFlow'
    ),
    'in_app', jsonb_build_object(
      'enabled', true,
      'severity', 'WARNING',
      'title', 'PO approval required (48h Escalation): {{po_number}}',
      'body', 'Purchase order {{po_number}} for {{site_name}} ({{total_amount}}) is waiting for your 48-hour escalation decision. Open the request in ProcureFlow.',
      'action_label', 'Review PO'
    )
  ),
  to_jsonb(ARRAY['po_number','site_name','requester_name','total_amount','primary_approver_name','recipient_name','final_approver_name','action_url']),
  true
),
(
  'PO_ESCALATED_72H_FINAL',
  'PO Approval Escalation (72h Final)',
  'Dispatched to the 72-hour final executive approver when a purchase order remains pending past 72 hours',
  'PO_ESCALATED_TO_COO',
  'APPROVAL',
  jsonb_build_object(
    'email', jsonb_build_object(
      'enabled', true,
      'subject', '72H FINAL ESCALATION: Purchase Order Approval Required — {{po_number}} ({{site_name}})',
      'cta_label', 'Review & Approve in ProcureFlow',
      'html_body', '<p style="margin-top:0;">Dear {{recipient_name}},</p><p>Purchase Order <strong>{{po_number}}</strong> for <strong>{{site_name}}</strong> ({{total_amount}}) has exceeded <strong>72 hours</strong> awaiting approval and has been escalated to you for final executive decision.</p><table style="width:100%;border-collapse:collapse;margin:18px 0;background:#f8fafc;border-radius:8px;overflow:hidden;border:1px solid #e2e8f0;"><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">PO Reference</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{po_number}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Facility</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{site_name}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Requester</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{requester_name}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Total Value</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{total_amount}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Primary Approver</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">{{primary_approver_name}}</td></tr><tr><td style="padding:8px 12px;color:#64748b;">Escalation Stage</td><td style="padding:8px 12px;font-weight:700;color:#dc2626;">72-Hour Final Executive Escalation</td></tr></table><div style="margin:24px 0 8px;"><a href="{{action_url}}" style="display:inline-block;background:#0284c7;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">Review &amp; Approve in ProcureFlow</a></div>'
    ),
    'teams', jsonb_build_object(
      'enabled', true,
      'color', 'DC2626',
      'title', '72h Final Escalation Approval Required: {{po_number}}',
      'subtitle', '{{site_name}} • 72h Final Executive Escalation • ProcureFlow Approvals',
      'cta_label', 'Review & Approve in ProcureFlow'
    ),
    'in_app', jsonb_build_object(
      'enabled', true,
      'severity', 'CRITICAL',
      'title', 'PO approval required (72h Final Escalation): {{po_number}}',
      'body', 'Purchase order {{po_number}} for {{site_name}} ({{total_amount}}) is waiting for your 72-hour final executive decision. Open the request in ProcureFlow.',
      'action_label', 'Review PO'
    )
  ),
  to_jsonb(ARRAY['po_number','site_name','requester_name','total_amount','primary_approver_name','recipient_name','final_approver_name','action_url']),
  true
)
ON CONFLICT (template_key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  event_type = EXCLUDED.event_type,
  category = EXCLUDED.category,
  channels = EXCLUDED.channels,
  variables = EXCLUDED.variables,
  updated_at = now();

-- Clean up mojibake icon on PO_APPROVAL_REQUEST teams title if present
UPDATE public.notification_templates
SET channels = jsonb_set(channels, '{teams,title}', '"Purchase Order Approval Required: {{po_number}}"', true),
    updated_at = now()
WHERE template_key = 'PO_APPROVAL_REQUEST'
  AND channels->'teams'->>'title' LIKE '%ðŸ%';

GRANT SELECT ON public.notification_templates TO service_role;
