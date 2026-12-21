import {
  handleDirectorySuggest,
  handleSendInviteEmail,
  handleSendNotificationEmail,
  handleSendTeamsNotification,
  handleTeamsBotWebhook,
} from './interactive.mjs';
import {
  handleActivateFuturePrices,
  handleEscalateOverduePos,
  handleIngestSupplierEmail,
  handleNotifySlaBreach,
  handleSyncDirectory,
  handleSyncShortSupply,
} from './scheduled.mjs';
import {
  handleDownloadSupplierSourceReport,
  handleReviewSupplierSourceReport,
} from './supplierReports.mjs';

export const DEFAULT_FUNCTION_HANDLERS = {
  'directory-suggest': handleDirectorySuggest,
  'send-notification-email': handleSendNotificationEmail,
  'send-invite-email': handleSendInviteEmail,
  'send-teams-notification': handleSendTeamsNotification,
  'teams-bot-webhook': handleTeamsBotWebhook,
  'download-supplier-source-report': handleDownloadSupplierSourceReport,
  'review-supplier-source-report': handleReviewSupplierSourceReport,
  'sync-directory': handleSyncDirectory,
  'activate-future-prices': handleActivateFuturePrices,
  'notify-sla-breach': handleNotifySlaBreach,
  'escalate-overdue-pos': handleEscalateOverduePos,
  'ingest-supplier-email': handleIngestSupplierEmail,
  'sync-short-supply': handleSyncShortSupply,
};
