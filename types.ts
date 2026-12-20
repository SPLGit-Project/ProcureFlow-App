


export type UserRole = string; // Was union, now string to support dynamic roles

export type PermissionId =
  | 'view_dashboard'
  | 'view_items'
  | 'view_stock'
  | 'view_mapping'
  | 'view_suppliers'
  | 'view_sites'
  | 'view_workflow'
  | 'view_security'
  | 'view_notifications'
  | 'view_branding'
  | 'view_active_requests'
  | 'view_completed_requests'
  | 'create_request'
  | 'view_all_requests'
  | 'approve_requests'
  | 'approve_item_requests'
  | 'link_concur'
  | 'receive_goods'
  | 'view_finance'
  | 'view_reports'
  | 'manage_finance'
  | 'manage_settings'
  | 'manage_items'
  | 'manage_suppliers'
  | 'manage_development'
  | 'manage_item_requests'
  | 'manage_item_definition'
  | 'manage_purchase_pricing'
  | 'view_purchase_pricing'
  | 'manage_sell_pricing'
  | 'view_sell_pricing'
  | 'override_margin_threshold'
  | 'manage_pricing_schedules'
  | 'publish_items'
  | 'view_audit_logs'
  | 'manage_branding'
  | 'manage_sites'
  // Granular Admin Permissions
  | 'manage_users'
  | 'manage_roles'
  | 'manage_workflows'
  | 'manage_email_templates'
  | 'manage_data_sync'
  | 'manage_data_migration'
  | 'manage_eom_reconciliation'
  | 'manage_lifecycle_triggers'
  // Data Export Governance
  | 'export_orders'
  | 'export_catalog'
  | 'export_reports'
  | 'export_audit_logs'
  // Operational Governance
  | 'delete_requests'
  | 'edit_po_lines'
  | 'cancel_po'
  | 'override_sod';

export interface FeatureFlags {
  previewEnabled: boolean;
  previewWriteBlock: boolean;
  goLiveEnabled: boolean;
  uiRevampEnabled: boolean;
  smartBuyingV2Enabled: boolean;
  integrationsEnabled: boolean;
  approvedCatalogueEnforced: boolean;
}

export interface ItemCreationPreviewConfig {
  previewEnabled: boolean;
  previewWriteBlock: boolean;
  goLiveEnabled: boolean;
}

export interface MarginThresholds {
  defaultPercent:   number;
  standard:         number;
  contract:         number;
  customerSpecific: number;
  promotional:      number;
  customerGroup:    number;
}

export interface Permission {
    id: PermissionId;
    label: string;
    description: string;
    category: 'General' | 'Admin' | 'Commercial';
}

export interface RoleDefinition {
    id: string;
    name: string;
    description: string;
    permissions: PermissionId[];
    isSystem: boolean; // System roles cannot be deleted
    maxApprovalLimit?: number; // Max $ amount role can approve (0 = unlimited)
    maxOrderLimit?: number;    // Max $ amount role can create (0 = unlimited)
    siteScopeMode?: 'ALL' | 'ASSIGNED' | 'REGIONAL';
    allowedCategories?: string[];
    enforceSod?: boolean;      // Prevent self-approval of requests
    parentRoleId?: string;
    isTemplate?: boolean;
}

export interface UserPreferences {
  theme: 'light' | 'dark';
  activeSiteIds: string[];
  featureUpdatesHidden?: boolean;
}

export interface User {
  id: string;
  name: string;
  role: UserRole; // Effective active role for the current session
  roleIds?: UserRole[]; // All assigned roles persisted in user_roles
  realRole?: UserRole; // Default DB role during session-based switching
  avatar: string;
  email: string;
  jobTitle?: string;
  status?: 'APPROVED' | 'PENDING_APPROVAL' | 'REJECTED' | 'ARCHIVED';
  createdAt?: string;
  siteIds: string[]; // List of site IDs this user has access to
  department?: string;
  approvalReason?: string;
  invitedAt?: string;
  invitationExpiresAt?: string;
  preferences?: UserPreferences;
  pwaInstallPromptHidden?: boolean;
}

export interface EmailTemplate {
  subject: string;
  body: string; // HTML supported
  fromEmail?: string;
}

export interface HomeExperienceConfig {
  greetingMode: 'custom' | 'random';
  greetingText?: string;
  quoteMode: 'custom' | 'random';
  quoteText?: string;
  messageType?: 'quote' | 'announcement';
}

export interface AppBranding {
  appName: string;
  logoUrl: string;
  primaryColor: string; // Hex code
  secondaryColor: string; // Hex code
  fontFamily: 'sans' | 'serif' | 'mono';
  sidebarTheme?: 'light' | 'dark' | 'system' | 'brand';
  
  // Menu Configuration
  menuConfig?: MenuItemConfig[];
  emailTemplate?: EmailTemplate;
  homeExperience?: HomeExperienceConfig;
}

export interface MenuItemConfig {
    id: string; // Matches NavItemConfig.id
    order: number;
    isVisible: boolean;
    customLabel?: string;
    label?: string; // Display label
    iconName?: string; // Icon name reference
    isSystem?: boolean; // System-protected items
    path?: string; // Navigation path
    category?: string; // Sidebar grouping category
}

export interface AuthConfig {
    enabled: boolean;
    provider: 'AZURE_AD';
    tenantId: string;
    clientId: string;
    allowedDomains: string[]; // e.g. ["procureflow.com"]
}

export interface Site {
    id: string;
    name: string;
    suburb: string;
    address: string;
    state: string;
    zip: string;
    contactPerson: string;
}

export interface SupplierContact {
  id: string;
  name: string;
  email: string;
  phone?: string;
  role?: string;
  isPrimary?: boolean;
}

export interface Supplier {
  id: string;
  name: string;
  contactEmail: string;
  keyContact: string;
  phone: string;
  address: string;
  categories: string[];
  contacts?: SupplierContact[];
}

export interface ItemPriceOption {
  id: string;
  label: string;
  price: number;
  isDefault?: boolean;
  activeFlag?: boolean;
  provenance?: 'generated' | 'explicit' | 'legacy_unverified';
}

export interface Item {
  id: string;
  sku: string; // Internal SKU (Mapped from SAP_Item_Code)
  name: string;
  description: string;
  unitPrice: number; // Default/Internal Price
  uom: string; // Unit of Measure
  upq?: number; // Unit per Quantity
  cartonQty?: number; // Carton / Pack Size Multiple
  category: string;
  subCategory?: string; // New field for hierarchy
  categoryId?: string; // Foreign key for category
  status?: string; // E.g. 'ACTIVE', 'INACTIVE'
  stockLevel: number; // Deprecated
  supplierId: string; // Deprecated
  
  // Legacy Attributes
  specs?: {
    weight?: string;
    color?: string;
    size?: string;
    material?: string;
    measurements?: string;
    priceOptions?: ItemPriceOption[];
    [key: string]: unknown;
  };
  priceOptions?: ItemPriceOption[];
  isRfid?: boolean;
  isCog?: boolean; // Customer Owned Goods
  
  // Categorization & Metadata
  rangeName?: string;
  stockType?: string;
  activeFlag?: boolean;
  createdAt?: string;
  updatedAt?: string;
  
  // Normalization
  sapItemCodeRaw?: string;
  sapItemCodeNorm?: string;
  
  // Master Data Fields
  defaultOrderMultiple?: number;
  totalAvailableOrderQty?: number;

  // Extended Attributes
  itemWeight?: number;
  itemPool?: string;
  itemCatalog?: string;
  itemType?: string;
  rfidFlag?: boolean;
  itemColour?: string;
  itemPattern?: string;
  itemMaterial?: string;
  itemSize?: string;
  measurements?: string;
  cogFlag?: boolean;
  cogCustomer?: string;
  minLevel?: number;
  maxLevel?: number;

  // Governed Pricing & Workflow
  workflowStatus?: string;
  currentLandedCost?: number;
  preferredSupplierId?: string;
}

export interface SupplierCatalogItem {
  id: string;
  itemId: string; // Link to internal Item
  supplierId: string;
  supplierSku: string;
  price: number;
}

export interface IncomingStock {
  month: string; // e.g., "Dec 2025"
  qty: number;
}

export interface SupplierStockSnapshot {
  id: string;
  supplierId: string;
  supplierSku: string;
  sourceSupplierSku?: string; // Original workbook identifier, before legacy SPL-code mapping.
  productName: string;
  
  // Categorization
  customerStockCode?: string;
  range?: string;
  category?: string;
  subCategory?: string;
  stockType?: string;

  // Normalization
  customerStockCodeRaw?: string;
  customerStockCodeNorm?: string;
  customerStockCodeAltNorm?: string;
  
  // Quantities
  cartonQty?: number;
  stockOnHand: number;
  committedQty: number;
  backOrderedQty: number;
  availableQty: number; // The "truth" base
  totalStockQty: number;
  
  // Financials
  unitPrice?: number; // Internal / Cost
  sellPrice?: number; // Sell $ (from report)
  sohValueAtSell?: number; // SOH $ @ Sell (from report)

  incomingStock?: IncomingStock[];
  snapshotDate: string; // ISO string
  sourceReportName: string;
}

export type EmailIngestionStatus = 'PENDING' | 'PROCESSING' | 'PROCESSED' | 'REJECTED_STALE' | 'NEEDS_SUPPLIER' | 'FAILED' | 'SKIPPED';

export interface EmailIngestionQueueItem {
  id: string;
  messageId: string;
  attachmentName: string;
  storagePath: string;
  fromAddress?: string;
  subject?: string;
  receivedAt?: string;
  detectedSupplierId?: string;
  detectedSupplierName?: string;
  reportDate?: string;
  rowsImported?: number;
  status: EmailIngestionStatus;
  error?: string;
  createdAt: string;
  processedAt?: string;
}

export type MappingStatus = 'PROPOSED' | 'CONFIRMED' | 'REJECTED';
export type MappingMethod = 'MANUAL' | 'IMPORT' | 'AUTO' | 'AUTO_V2' | 'MEMORY' | 'LEGACY' | 'AUTO_NORM' | 'AUTO_ALT' | 'AUTO_LEGACY' | 'AUTO_FUZZY';

export interface MappingComponent {
    type: string;
    detail: string;
    score: number;
}

export interface MappingJustification {
    components: MappingComponent[];
}

export interface SupplierProductMap {
  id: string;
  supplierId: string;
  productId: string; // Internal Item ID
  supplierSku: string;
  supplierCustomerStockCode?: string;
  matchPriority: number;
  packConversionFactor: number;
  mappingStatus: MappingStatus;
  mappingMethod: MappingMethod;
  confidenceScore: number;
  updatedAt: string;
  
  // v2 Fields
  mappingJustification?: MappingJustification; // JSONB
  manualOverride?: boolean;
  
  // Joins (optional for UI)
  supplierName?: string;
  productName?: string;
  internalSku?: string;
}

export interface ProductAvailability {
  id: string;
  productId: string;
  supplierId: string;
  availableUnits: number;
  availableOrderQty: number; // The calculated ordering number
  updatedAt: string;
}



export type SpendType = 'DEPLETION' | 'NEW_BUSINESS' | 'LINEN_HUB' | 'CAPEX' | 'MAINTENANCE';
export type SpendSector = 'ACCOMMODATION' | 'HEALTHCARE' | 'MINING' | 'LINEN_HUB' | 'OTHER' | 'COMBINED';
export type SpendCategory = 'ACCOMMODATION' | 'HEALTHCARE' | 'MINING' | 'LINEN_HUB' | 'OTHER';
export type ContractStream = 'BAU' | 'RHC' | 'HSV' | 'DEFENCE' | 'MINING' | 'OTHER';

export interface SiteBudgetConfig {
  siteName: string;
  branchCode: string;
  annualDepletionBudget: number;
  monthlyDepletionBudget: number;
  annualNewBusinessBudget: number;
  monthlyNewBusinessBudget: number;
  annualTotalBudget: number;
}

export interface EomPivotCell {
  accommodation: number;
  healthcare: number;
  total: number;
}

export interface EomPivotRow {
  branch: string;
  siteName: string;
  depletion: EomPivotCell;
  newBusiness: EomPivotCell;
  linenHub: EomPivotCell;
  grandTotal: EomPivotCell;
}

export interface EomTrackingRow {
  branch: string;
  siteName: string;
  depletionYtd: number;
  newBusinessYtd: number;
  depletionCurrentMonth: number;
  newBusinessCurrentMonth: number;
  monthlyBudgetDepletion: number;
  monthlyBudgetNewBusiness: number;
  varianceDepletion: number;
  varianceNewBusiness: number;
  spendYtdPercent: number;
  totalAnnualBudget: number;
}

export interface EomContractSubtotals {
  hsvYtd: number;
  rhcDepletionYtd: number;
  rhcNewBusinessYtd: number;
  linenHubBudgetTotal: number;
  linenHubYtd: number;
  linenHubCurrentMonth: number;
  linenHubRemaining: number;
  grandTotalBudget: number;
  grandTotalActualsYtd: number;
}

export interface EomReconciliationResult {
  month: string;
  year: number;
  pivotRows: EomPivotRow[];
  pivotTotals: {
    depletion: EomPivotCell;
    newBusiness: EomPivotCell;
    linenHub: EomPivotCell;
    grandTotal: EomPivotCell;
  };
  trackingRows: EomTrackingRow[];
  contractSubtotals: EomContractSubtotals;
  rawProcessedRows: Record<string, any>[];
}

export interface LinenBudgetRecord {
  id?: string;
  financialYear: string;
  isCurrent: boolean;
  siteCode: string;
  siteName: string;
  annualDepletion: number;
  monthlyDepletion: number;
  annualNewBusiness: number;
  monthlyNewBusiness: number;
  customMonthlyBudgets?: number[] | null;
  sortOrder: number;
  createdAt?: string;
  updatedAt?: string;
  updatedBy?: string;
}

export interface LinenBudgetSummary {
  financialYear: string;
  isCurrent: boolean;
  records: LinenBudgetRecord[];
  totalDepletion: number;
  totalNewBusiness: number;
  totalSites: number;
  linenHub: number;
  grandTotal: number;
}

export interface EomMonthlyOverride {
  id?: string;
  financialYear: string;
  monthIndex: number; // 1 = Jul, 2 = Aug, ..., 12 = Jun
  siteCode: string; // 'MEL_ALB', 'SYD', 'ADL', 'BNE', 'CNS', 'MKY', 'PER', 'HOL'
  spendType: 'DEPLETION' | 'NEW_BUSINESS';
  overrideAmount: number;
  adjustmentNotes?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface EomMonthlyGridSiteRow {
  siteCode: string;
  siteName: string;
  monthlyActuals: (number | null)[]; // 12 elements (Jul to Jun)
  monthlyBudgets: number[]; // 12 elements
  balanceYtg: number;
  spendYtdPercent: number;
}

export interface EomMonthDefinition {
  monthIndex: number; // 1 to 12
  label: string; // 'Jul-26', 'Aug-26', etc.
  shortMonth: string; // 'Jul', 'Aug', etc.
  calendarMonth: number; // 7, 8, ..., 12, 1, ..., 6
  calendarYear: number; // 2026 or 2027
}

export type POStatus = 
  | 'DRAFT' 
  | 'PENDING_APPROVAL' 
  | 'ESCALATED'
  | 'REJECTED' 
  | 'APPROVED_PENDING_CONCUR_REQUEST'
  | 'APPROVED_PENDING_CONCUR' // Approved internally, waiting for user to create in Concur
  | 'ACTIVE' // Created in Concur, ready for delivery
  | 'RECEIVED' 
  | 'VARIANCE_PENDING'
  | 'CLOSED'
  | 'CANCELLED';

export interface PORequest {
  id: string;
  displayId?: string; // For user-facing formatted ID
  requestDate: string;
  requesterId: string;
  requesterName: string;
  siteId?: string; // ID reference for DB
  site: string; // Name reference
  supplierId: string;
  supplierName: string;
  status: POStatus;
  totalAmount: number; // Stored subtotal (Ex-GST) for backwards compatibility
  subtotalAmount?: number; // Explicit Ex-GST subtotal
  taxTotalAmount?: number; // Total GST amount
  totalAmountIncGst?: number; // Gross total amount including GST
  approvalHistory: ApprovalEvent[];
  lines: POLineItem[];
  deliveries: DeliveryHeader[];
  
  // Categorisation & EOM Tracking Fields
  spendType?: SpendType;
  sector?: SpendSector;
  contractStream?: ContractStream;
  concurPrNumber?: string;
  concurRequestNumber?: string;
  concurPoNumber?: string;
  customerName?: string;
  reasonForRequest?: 'Depletion' | 'New Customer' | 'Other';
  comments?: string;
  createdAt?: string;
  updatedAt?: string;
  submitDate?: string;
  hasDiscrepancy?: boolean;
  approvedAt?: string;
  reservationExpiresAt?: string;
  concurLinkedAt?: string;
  cancellationReason?: string;
  autoCancelledAt?: string;
  assignedApproverId?: string;
  // Display-only copy of the persisted routing assignment.
  routingAssignedApproverId?: string;
  approvalEscalationStage?: 'INTERMEDIATE' | 'FINAL';
  approvalEscalationAssigneeName?: string;
  isNonDefaultSupplier?: boolean;
  nonDefaultSupplierReason?: string;
}

export interface POLineItem {
  id: string;
  itemId: string;
  itemName: string;
  sku: string; // Supplier SKU
  quantityOrdered: number;
  quantityReceived: number;
  unitPrice: number;
  totalPrice: number;
  upq?: number; // Units Per Quantity (Pack Size)
  priceOptionId?: string;
  priceOptionLabel?: string;
  // GST and Tax Calculation
  taxCode?: string; // e.g. 'GST', 'FRE'
  taxRate?: number; // percentage, e.g. 10.00
  taxAmount?: number; // calculated GST amount
  totalPriceIncGst?: number; // gross total amount (totalPrice + taxAmount)
  // Concur Linkage
  concurPoNumber?: string; // The external PO number from Concur
  isForceClosed?: boolean; // If true, line is considered complete even if qty < ordered
  
  // Delivery Timing
  needByDate?: string; // Requested delivery date / Need by date for this line item

  // Governed Pricing
  sellPriceRecordId?: string; // Links to the specific item_sell_prices record used
  priceAtOrderTime?: number; // Snapshot of the price at the time of order creation
}

export interface ApprovalEvent {
  approverId?: string;
  id: string;
  approverName: string;
  date: string;
  action: 'APPROVED' | 'REJECTED' | 'SUBMITTED' | 'ADMIN_OVERRIDE' | 'DRAFT_SAVED' | 'SYSTEM_CANCELLED' | 'STOCK_RE_RESERVED';
  comments?: string;
}

export interface DeliveryHeader {
  id: string;
  date: string;
  docketNumber: string;
  receivedBy: string;
  receivedById?: string;
  lines: DeliveryLineItem[];
}

export interface DeliveryLineItem {
  id: string; // Unique ID for this specific delivery event line
  poLineId: string;
  quantity: number;
  // Finance Fields
  invoiceNumber?: string;
  invoiceDate?: string;
  isCapitalised: boolean;
  capitalisedDate?: string; // Changed from capitalisedMonth to full date
  freightAmount?: number;
}

// --- Workflow & Admin Types ---

export interface StepNotificationRule {
    id: string;
    trigger: 'ON_START' | 'ON_APPROVE' | 'ON_REJECT' | 'ON_OVERDUE';
    recipientType: 'USER' | 'ROLE' | 'REQUESTER' | 'EMAIL';
    recipientId: string;
    channels: { email: boolean; inApp: boolean; teams: boolean; };
    customMessage?: string;
}

export interface WorkflowSLA {
    warnAfterHours?: number;
    escalateAfterHours?: number;
    escalateToRoleId?: string;
}

export interface WorkflowStep {
    id: string;
    stepName: string;
    approverRole?: UserRole; // Deprecated in favor of approverId + approverType
    approverType: 'ROLE' | 'USER';
    approverId: string; // Role ID or User ID
    conditionType: 'ALWAYS' | 'AMOUNT_GT';
    conditionValue?: number;
    order: number;
    isActive: boolean;
    notifications?: StepNotificationRule[]; // Embedded rules
    sla?: WorkflowSLA; // Service Level Agreement
}


export type NotificationEventType = 
  | 'PO_CREATED' 
  | 'PO_APPROVED' 
  | 'PO_REJECTED' 
  | 'DELIVERY_RECEIVED' 
  | 'STOCK_LOW' 
  | 'PO_CAPITALIZED'
  | 'PO_CANCELLED_RESERVATION_EXPIRED'
  | 'PO_RESERVATION_WARNING';

export interface NotificationRecipient {
    id: string; // Role ID, User ID, "requester", or email address
    type: 'ROLE' | 'USER' | 'EMAIL' | 'REQUESTER';
    label?: string; // Display name
    channels: {
        email: boolean;
        inApp: boolean;
        teams: boolean;
    };
}

export interface NotificationRule {
    id: string;
    eventType: NotificationEventType;
    label: string;
    isActive: boolean;
    recipients: NotificationRecipient[];
}

export interface AppNotification {
    id: string;
    userId: string;
    title: string;
    message: string;
    isRead: boolean;
    link?: string;
    createdAt: string;
}

export type AttributeType =
    | 'CATEGORY'
    | 'SUB_CATEGORY'
    | 'POOL'
    | 'CATALOG'
    | 'UOM'
    | 'TYPE'
    | 'PREVIEW_REQUEST_TYPE'
    | 'PREVIEW_DEPARTMENT'
    | 'PREVIEW_BUSINESS_UNIT'
    | 'PREVIEW_BUSINESS_REASON'
    | 'PREVIEW_PRICE_TYPE'
    | 'PREVIEW_TAX_CODE'
    | 'PREVIEW_CUSTOMER_PRICING_GROUP'
    | 'PREVIEW_APPROVAL_RULE_TYPE'
    | 'PREVIEW_SAP_MAPPING'
    | 'PREVIEW_SUPPLIER_EXT';


export interface AttributeOption {
    id: string;
    type: AttributeType;
    value: string;
    parentId?: string; // For SubCategory -> Category
    parentIds?: string[]; // Multi-parent support
    activeFlag: boolean;
    createdAt?: string;
    updatedAt?: string;
}

export interface SystemAuditLog {
    id: string;
    actionType: string; // e.g., 'ITEM_IMPORT', 'ITEM_EXPORT'
    performedBy: string; // User ID
    performedByName?: string; // Joined User Name
    summary: Record<string, unknown>; // JSONB
    details: Record<string, unknown>; // JSONB
    createdAt: string;
}

// --- Item Creation Preview / Research Types ---

export type PreviewItemRequestStatus =
    | 'Draft'
    | 'Submitted'
    | 'Duplicate Review Required'
    | 'Data Review'
    | 'Pricing Review'
    | 'Approval Pending'
    | 'Revision Required'
    | 'Approved'
    | 'Publishing'
    | 'Partially Published'
    | 'Fully Published'
    | 'Active'
    | 'Replaced'
    | 'Retired'
    | 'Rejected / On Hold';

export type PreviewItemRequestType =
    | 'New Purchase Item'
    | 'New Sale Item'
    | 'Purchase + Sale Item'
    | 'Replacement Item'
    | 'Customer Own Goods Item'
    | 'Bundle-Only Item'
    | 'LinenHub-Only Item'
    | 'Shared Operational Item';

export type PreviewDuplicateOutcome = 'NoDuplicate' | 'UseExisting' | 'SimilarNewRequired';

export type PreviewPublicationStatus = 'Pending' | 'Published' | 'Acknowledged' | 'Failed' | 'Retrying';

export interface PreviewValidationSummary {
    isValid: boolean;
    errors: string[];
    warnings: string[];
}

export interface PreviewDuplicateCandidate {
    source: 'LIVE_ITEM' | 'PREVIEW_REQUEST' | 'SUPPLIER_MAPPING' | 'STOCK_SNAPSHOT';
    sourceId: string;
    sku?: string;
    name: string;
    supplierName?: string;
    category?: string;
    score: number;
    matchType: string;
    reasons: string[];
}

export interface PreviewItemRequest {
    id: string;
    requestNumber: string;
    requestType: PreviewItemRequestType | string;
    lifecycleStatus: PreviewItemRequestStatus;
    requestorUserId?: string;
    requestorName?: string;
    department?: string;
    businessUnit?: string;
    branchSiteId?: string;
    branchSiteName?: string;
    requiredActivationDate?: string;
    businessReason?: string;
    businessReasonDetail?: string;
    newOrReplacement: 'New Item' | 'Replacement';
    existingItemId?: string;
    customerReference?: string;
    proposedDescription: string;
    itemGroup?: string;
    division?: string;
    purchaseEnabled: boolean;
    saleEnabled: boolean;
    bundleEnabled: boolean;
    linenhubEnabled: boolean;
    salesforceVisible: boolean;
    duplicateCheckId?: string;
    currentMarginPercent?: number;
    currentMarginAmount?: number;
    validationSummary?: PreviewValidationSummary;
    draftPayload?: Record<string, unknown>;
    createdBy?: string;
    createdAt?: string;
    updatedAt?: string;
}

export interface PreviewItemMasterDraft {
    id?: string;
    requestId: string;
    proposedSku: string;
    skuValidation?: PreviewValidationSummary & { collisionSources?: string[] };
    skuOverrideReason?: string;
    confirmedDescription?: string;
    itemCategory?: string;
    productType?: string;
    sizeCode?: string;
    varietyCode?: string;
    colourCode?: string;
    gsmCode?: string;
    rfidFlag: boolean;
    cogFlag: boolean;
    cogCustomer?: string;
    itemWeight?: number;
    purchaseUom?: string;
    saleUom?: string;
    metadata?: Record<string, unknown>;
    lockedAt?: string;
}

export interface PreviewPurchasePriceDraft {
    id?: string;
    requestId: string;
    supplierId?: string;
    supplierName?: string;
    supplierItemCode?: string;
    purchaseUom?: string;
    purchasePriceExGst?: number;
    purchaseCurrency?: string;
    minimumOrderQuantity?: number;
    leadTimeDays?: number;
    freightHandlingCost?: number;
    landedCost?: number;
    effectiveFrom?: string;
    effectiveTo?: string;
    validationSummary?: PreviewValidationSummary;
    lockedAt?: string;
}

export interface PreviewSellPriceDraft {
    id?: string;
    requestId: string;
    priceType: 'Standard' | 'Group' | 'Customer-Specific' | 'Contract' | 'Promotional' | string;
    customerReference?: string;
    customerGroupReference?: string;
    saleUom?: string;
    sellPriceExGst?: number;
    taxCode?: string;
    effectiveFrom?: string;
    effectiveTo?: string;
    marginPercent?: number;
    marginAmount?: number;
    approvalRequired?: boolean;
    publishToSalesforce: boolean;
    publishToBundle: boolean;
    publishToLinenHub: boolean;
    validationSummary?: PreviewValidationSummary;
    lockedAt?: string;
}

export interface PreviewDuplicateCheck {
    id: string;
    requestId: string;
    searchTimestamp: string;
    searchTerms: Record<string, unknown>;
    candidates: PreviewDuplicateCandidate[];
    matchCount: number;
    highestMatchScore: number;
    selectedOutcome: PreviewDuplicateOutcome;
    justification?: string;
    performedBy?: string;
}

export interface PreviewPublicationEvent {
    id: string;
    requestId: string;
    eventType: string;
    eventVersion: string;
    correlationId: string;
    sourceSystem: string;
    targetSystem: 'Bundle' | 'LinenHub' | 'Salesforce' | 'Internal Catalogue' | string;
    payloadHash: string;
    payload: Record<string, unknown>;
    status: PreviewPublicationStatus;
    retryCount: number;
    lastError?: string;
    externalItemId?: string;
    externalPriceId?: string;
    publishedAt?: string;
    acknowledgedAt?: string;
    createdAt?: string;
    updatedAt?: string;
}

export interface PreviewItemRequestBundle {
    request: PreviewItemRequest;
    masterDraft?: PreviewItemMasterDraft;
    purchaseDraft?: PreviewPurchasePriceDraft;
    sellDraft?: PreviewSellPriceDraft;
    duplicateChecks: PreviewDuplicateCheck[];
    publicationEvents: PreviewPublicationEvent[];
}

// --- Simplified Workflow System Types ---

export type WorkflowType = 'APPROVAL' | 'POST_APPROVAL' | 'POST_DELIVERY' | 'POST_CAPITALIZATION';

export interface WorkflowConfiguration {
    id: string;
    workflowType: WorkflowType;
    isEnabled: boolean;
    
    // Email Configuration
    emailEnabled: boolean;
    emailSubject: string;
    emailBody: string;
    
    // In-App Notification
    inappEnabled: boolean;
    inappTitle: string;
    inappMessage: string;
    
    // Recipients - Enhanced for multi-select
    recipientType: 'ROLE' | 'USER' | 'REQUESTER' | 'CUSTOM';
    recipientIds?: string[]; // Changed from recipientId to support multiple
    includeRequester?: boolean; // NEW: Include requester in addition to role/users
    
    // App Settings
    appUrl?: string; // NEW: For generating email CTA links
    escalationHours?: number;
    
    createdAt?: string;
    updatedAt?: string;
}

export interface InAppNotification {
    id: string;
    userId: string;
    title: string;
    message: string;
    type: string;
    relatedRequestId?: string;
    relatedPoId?: string;
    isRead: boolean;
    createdAt: string;
    category?: NotificationCategory;
    severity?: NotificationSeverity;
    action_url?: string;
    action_label?: string;
    entity_type?: string;
    entity_id?: string;
}

export interface WorkflowPreviewData {
    // User information
    approver_name: string;
    requester_name: string;
    recipient_name: string;
    
    // PO details
    po_number: string;
    total_amount: string;
    supplier_name: string;
    site_name: string;
    item_count: string; // NEW
    status: string; // NEW
    
    // Dates
    request_date: string; // NEW
    approval_date: string;
    delivery_date: string;
    capitalization_date: string;
    
    // App branding
    app_name: string;
    app_logo: string; // NEW
    organization_name: string; // NEW
    current_year: string; // NEW
    
    // Links and actions
    action_link: string; // NEW: Replaces individual links
    action_text: string; // NEW: CTA button text
    approval_link: string; // Legacy support
    po_link: string; // Legacy support
    
    // Additional context
    reason_for_request: string;
}

// ── Unified Modern Workflow & Notification System Types ───────────────────────

export type WorkflowCategory = 'PROCUREMENT' | 'ITEM_LIFECYCLE' | 'PRICING' | 'SYSTEM';

export type WorkflowConditionOperator =
  | 'EQUALS'
  | 'NOT_EQUALS'
  | 'GREATER_THAN'
  | 'GREATER_THAN_OR_EQUAL'
  | 'LESS_THAN'
  | 'LESS_THAN_OR_EQUAL'
  | 'CONTAINS'
  | 'IN_LIST';

export interface WorkflowCondition {
  field: string;
  operator: WorkflowConditionOperator;
  value: string | number | boolean | string[];
}

export interface WorkflowStageDefinition {
  stage_id: string;
  stage_name: string;
  description?: string;
  approver_type: 'ROLE' | 'USER' | 'BOTH' | 'AUTO' | 'REQUESTER_MANAGER';
  approver_id: string; // Role name/ID or User UUID
  approver_role?: string; // Designated or fallback role ID
  approver_user_id?: string; // Designated specific individual UUID
  sla_hours: number;
  condition?: WorkflowCondition;
  escalate_to_type?: 'ROLE' | 'USER';
  escalate_to_role?: string;
  escalate_to_user_id?: string;
  escalate_after_hours?: number;
  auto_action?: 'APPROVE' | 'REJECT' | 'ESCALATE';
}

export interface WorkflowStageNotificationTrigger {
  trigger: 'ON_STAGE_ENTER' | 'ON_APPROVED' | 'ON_REJECTED' | 'ON_SLA_WARNING' | 'ON_SLA_BREACH';
  template_key: string;
  channels: {
    in_app: boolean;
    email: boolean;
    teams: boolean;
  };
  custom_recipients?: Array<{
    type: 'ROLE' | 'USER' | 'REQUESTER' | 'CUSTOM_EMAIL';
    id: string;
  }>;
}

export type CanvasNodeType = 'TRIGGER' | 'CONDITION' | 'APPROVAL' | 'NOTIFICATION' | 'ACTION';

export interface CanvasNode {
  id: string;
  type: CanvasNodeType;
  title: string;
  subtitle?: string;
  x: number;
  y: number;
  data: {
    trigger_event?: string;
    approver_type?: 'ROLE' | 'USER' | 'BOTH' | 'AUTO' | 'REQUESTER_MANAGER';
    approver_id?: string;
    approver_role?: string;
    approver_user_id?: string;
    sla_hours?: number;
    escalate_to_role?: string;
    escalate_to_user_id?: string;
    escalate_after_hours?: number;
    condition?: WorkflowCondition;
    channel?: 'IN_APP' | 'TEAMS' | 'EMAIL' | 'ALL';
    severity?: NotificationSeverity;
    notification_title?: string;
    notification_body?: string;
    action_label?: string;
    action_url?: string;
    site_id?: string;
    auto_action?: 'AUTO_APPROVE' | 'READY_TO_CLOSE' | 'SYNC_CONCUR' | 'LOG_AUDIT' | string;
    [key: string]: unknown;
  };
}

export interface CanvasEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: 'default' | 'yes' | 'no';
  targetHandle?: 'default';
  label?: string;
}

export interface WorkflowCanvasData {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  zoom?: number;
  pan?: { x: number; y: number };
}

export interface UnifiedWorkflowDefinition {
  id: string;
  workflow_key: string;
  name: string;
  description?: string;
  category: WorkflowCategory;
  trigger_event: string;
  is_enabled: boolean;
  conditions: WorkflowCondition[];
  stages: WorkflowStageDefinition[];
  notification_rules: WorkflowStageNotificationTrigger[];
  canvas_data?: WorkflowCanvasData;
  created_at?: string;
  updated_at?: string;
  created_by?: string;
}

export type NotificationCategory = 'APPROVAL' | 'STATUS_CHANGE' | 'ITEM_LIFECYCLE' | 'PRICING' | 'DELIVERY' | 'ALERT' | 'SYSTEM' | 'GENERAL';
export type NotificationSeverity = 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL';

export interface NotificationChannelInApp {
  enabled: boolean;
  title: string;
  body: string;
  severity: NotificationSeverity;
  action_label?: string;
}

export interface NotificationChannelEmail {
  enabled: boolean;
  subject: string;
  html_body: string;
  cta_label?: string;
}

export interface NotificationChannelTeams {
  enabled: boolean;
  title: string;
  subtitle?: string;
  color?: string;
  cta_label?: string;
}

export interface NotificationTemplate {
  id: string;
  template_key: string;
  name: string;
  description?: string;
  event_type: string;
  category: NotificationCategory;
  channels: {
    in_app?: NotificationChannelInApp;
    email?: NotificationChannelEmail;
    teams?: NotificationChannelTeams;
  };
  variables: string[];
  is_system: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface UserNotificationPreferences {
  user_id: string;
  email_enabled: boolean;
  in_app_enabled: boolean;
  teams_enabled: boolean;
  sound_enabled: boolean;
  digest_frequency: 'INSTANT' | 'DAILY_DIGEST' | 'WEEKLY';
  quiet_hours_enabled: boolean;
  quiet_hours_start?: string; // e.g. "22:00"
  quiet_hours_end?: string;   // e.g. "07:00"
  category_overrides: Record<string, { email: boolean; in_app: boolean; teams: boolean }>;
  updated_at?: string;
}

export interface EnhancedAppNotification {
  id: string;
  user_id: string;
  title: string;
  message: string;
  type: string;
  category: NotificationCategory;
  severity: NotificationSeverity;
  action_url?: string;
  action_label?: string;
  entity_type?: 'PO' | 'ITEM_REQUEST' | 'PRICING_SCHEDULE' | 'SYSTEM' | string;
  entity_id?: string;
  is_read: boolean;
  read_at?: string;
  is_archived?: boolean;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export interface NotificationDeliveryLog {
  id: string;
  event_type: string;
  channel: 'IN_APP' | 'EMAIL' | 'TEAMS';
  recipient: string;
  status: 'DELIVERED' | 'FAILED' | 'SKIPPED' | 'QUEUED';
  title?: string;
  payload: Record<string, unknown>;
  error_message?: string;
  created_at: string;
}




// ── Item Lifecycle Types ──────────────────────────────────────────────────────

export type ItemWorkflowStatus =
  | 'LEGACY' | 'DRAFT' | 'DATA_REVIEW' | 'PRICING_REVIEW'
  | 'APPROVAL_PENDING' | 'APPROVED' | 'ACTIVE' | 'REPLACED' | 'RETIRED';

export type ItemRequestStatus =
  | 'DRAFT' | 'SUBMITTED' | 'DUPLICATE_REVIEW' | 'PROCUREMENT_REVIEW' | 'DATA_REVIEW'
  | 'PRICING_REVIEW' | 'APPROVAL_PENDING' | 'REVISION_REQUIRED'
  | 'APPROVED' | 'PUBLISHING' | 'PARTIALLY_PUBLISHED' | 'FULLY_PUBLISHED'
  | 'ACTIVE' | 'REPLACED' | 'RETIRED' | 'REJECTED';

export type ItemRequestType =
  | 'PURCHASE_AND_SALE' | 'PURCHASE_ONLY' | 'SALE_ONLY' | 'COG'
  | 'BUNDLE_LINENHUB_ONLY' | 'REPLACEMENT' | 'CUSTOMER_SPECIFIC' | 'SHARED_CATALOGUE';

export type SellPriceType =
  | 'STANDARD' | 'GROUP' | 'CUSTOMER_SPECIFIC' | 'CONTRACT' | 'PROMOTIONAL';

export type PurchasePriceStatus =
  | 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED_FUTURE' | 'ACTIVE' | 'SUPERSEDED' | 'EXPIRED' | 'REJECTED';

export interface ItemRequest {
  id: string;
  request_number: string;
  request_type: ItemRequestType;
  status: ItemRequestStatus;
  requestor_id: string;
  department?: string;
  business_unit?: string;
  item_description: string;
  business_reason: string;
  required_activation_date?: string;
  replacement_for_item_id?: string;
  customer_reference?: string;
  contract_reference?: string;
  target_bundle: boolean;
  target_linenhub: boolean;
  target_salesforce: boolean;
  target_sap: boolean;
  resulting_item_id?: string;
  revision_number: number;
  revision_reason?: string;
  is_urgent: boolean;
  attachments: Array<{ name: string; url: string; uploaded_at: string }>;
  submitted_at?: string;
  approved_at?: string;
  activated_at?: string;
  created_at: string;
  updated_at: string;
  // Wizard & workflow fields (added in migration item_requests_wizard_columns)
  wizard_draft?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  assigned_to?: string;
  assigned_at?: string;
  status_changed_at?: string;
  status_changed_by?: string;
  revision_requested_by?: string;
  // Display / code fields
  requestor_name?: string;
  proposed_code?: string;
  item_code?: string;
  customer_code?: string;
  // Spec / technical fields (filled by Procurement review step)
  spec_gsm?: number | null;
  spec_uom?: string;
  spec_upq?: number | null;
  spec_material?: string;
  spec_grade?: string;
  spec_width_cm?: number | null;
  spec_height_cm?: number | null;
  spec_notes?: string;
  procurement_reviewed_at?: string;
}

export interface ItemPurchasePrice {
  id: string;
  item_id: string;
  supplier_id: string;
  supplier_item_code?: string;
  purchase_price_ex_gst: number;
  currency: string;
  purchase_uom: string;
  pack_conversion_factor: number;
  moq?: number;
  lead_time_days?: number;
  freight_handling_cost: number;
  landed_cost: number;  // generated
  is_preferred_supplier: boolean;
  effective_from: string;
  effective_to?: string;
  status: PurchasePriceStatus;
  notes?: string;
  created_at: string;
}

export interface ItemSellPrice {
  id: string;
  item_id: string;
  price_type: SellPriceType;
  customer_id?: string;
  customer_group_id?: string;
  contract_id?: string;
  sale_uom: string;
  sell_price_ex_gst: number;
  tax_code: string;
  cost_basis: number;
  margin_percent: number;  // generated
  margin_amount: number;   // generated
  requires_margin_approval: boolean;
  publish_to_salesforce: boolean;
  publish_to_bundle: boolean;
  publish_to_linenhub: boolean;
  effective_from: string;
  effective_to?: string;
  status: PurchasePriceStatus;
  notes?: string;
  created_at: string;
}

export interface PricingSchedule {
  id: string;
  schedule_number: string;
  schedule_name: string;
  basis: 'CPI' | 'MWA' | 'BUSINESS_DECISION';
  basis_reference?: string;
  justification?: string;
  uplift_method: 'PERCENTAGE_INCREASE' | 'PERCENTAGE_DECREASE' | 'FIXED_AMOUNT_INCREASE' | 'FIXED_AMOUNT_DECREASE' | 'REPLACE_WITH_NEW_PRICE';
  uplift_value: number;
  price_type_filter?: string[];
  item_category_filter?: string[];
  new_effective_from: string;
  rounding_rule: string;
  minimum_margin_floor?: number;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'SCHEDULED' | 'EXECUTING' | 'COMPLETED' | 'CANCELLED' | 'FAILED';
  preview_item_count?: number;
  preview_prices_to_create?: number;
  preview_flagged_count?: number;
  preview_sample?: unknown;
  executed_at?: string;
  executed_by?: string;
  prices_created?: number;
  execution_errors?: unknown;
  created_by?: string;
  approved_by?: string;
  approved_at?: string;
  created_at: string;
  updated_at: string;
}

// --- Procurement Lifecycle Warning & Alert Triggers ---

export interface LifecycleTriggersConfig {
  stage1WarningHours: number;
  stage1AlertHours: number;
  stage2WarningDays: number;
  stage2AlertDays: number;
  stage3WarningDays: number;
  stage3AlertDays: number;
  stage4WarningDaysToNeedBy: number;
  stage4AlertOverdueDays: number;
  stage5WarningDays: number;
  stage5AlertDays: number;
}

export const DEFAULT_LIFECYCLE_TRIGGERS: LifecycleTriggersConfig = {
  stage1WarningHours: 48,
  stage1AlertHours: 120,
  stage2WarningDays: 3,
  stage2AlertDays: 7,
  stage3WarningDays: 3,
  stage3AlertDays: 7,
  stage4WarningDaysToNeedBy: 3,
  stage4AlertOverdueDays: 14,
  stage5WarningDays: 7,
  stage5AlertDays: 7,
};

export interface StageStatusResult {
  stageNum: number;
  alertCount: number;
  warningCount: number;
  status: 'NORMAL' | 'WARNING' | 'ALERT';
  alertItems: string[];
  warningItems: string[];
}
