import React, { createContext, useContext, useState, useEffect, ReactNode, useCallback } from 'react';
import { User, UserPreferences, PORequest, Supplier, Item, ApprovalEvent, DeliveryHeader, DeliveryLineItem, POLineItem, POStatus, SupplierCatalogItem, SupplierStockSnapshot, AppBranding, Site, WorkflowStep, NotificationRule, UserRole, RoleDefinition, Permission, PermissionId, SupplierProductMap, ProductAvailability, NotificationEventType, AttributeOption, SystemAuditLog, FeatureFlags, MarginThresholds, EmailIngestionQueueItem, EnhancedAppNotification } from '../types.ts';
import { db } from '../services/db.ts';
import { isSupabaseConfigured, supabase } from '../lib/supabaseClient.ts';
import { Session } from '@supabase/supabase-js';
import { DirectoryService } from '../services/graphService.ts';
import { notificationEngineService } from '../services/notificationEngineService.ts';
import { realtimeNotificationService } from '../services/realtimeNotificationService.ts';
import { siteApprovalIntegrationService } from '../services/siteApprovalIntegrationService.ts';
import { siteApprovalWorkflowService, SiteApprovalWorkflow } from '../services/siteApprovalWorkflowService.ts';
import { canonicalSupplierName, mergeSupplierRecords, normalizeSupplierContacts } from '../utils/suppliers.ts';
import { calculateItemRunningStock, StockBreakdown } from '../utils/reservationUtils.ts';
import { enrichSupplierMappings } from '../utils/supplierMappingIdentity.ts';
import {
    getSessionActivityStorageKey,
    SESSION_ACTIVITY_WRITE_THROTTLE_MS,
    SESSION_IDLE_TIMEOUT_MS,
    SESSION_WARNING_WINDOW_MS,
    writeSessionLogoutNotice
} from '../utils/sessionState.ts';
import { resetSessionLinenFact } from '../constants/linenFacts.ts';
import { SYDNEY_APPROVAL_SITE_ID, validLinkedRequestId } from '../utils/requestDeepLink.mjs';
import { clearFeatureUpdatePresentation, getFeatureUpdateSessionId } from '../utils/featureUpdateSession.ts';

export type MappingMutationResult = { status: 'applied' | 'applied_refresh_failed' | 'blocked_pending_recovery'; message?: string };
export type AutoMappingResult = MappingMutationResult & { confirmed: number; proposed: number };

interface DevelopmentFixtures {
  users: User[];
  roles: RoleDefinition[];
  sites: Site[];
  suppliers: Supplier[];
  items: Item[];
  catalog: SupplierCatalogItem[];
  stockSnapshots: SupplierStockSnapshot[];
  pos: PORequest[];
  workflowSteps: WorkflowStep[];
  notificationRules: NotificationRule[];
  adminUser: User | null;
}

const DEFAULT_HOME_EXPERIENCE = {
    greetingMode: 'random' as const,
    greetingText: '',
    quoteMode: 'random' as const,
    quoteText: '',
    messageType: 'quote' as const,
};

const DEFAULT_BRANDING: AppBranding = {
    appName: 'ProcureFlow',
    logoUrl: '',
    primaryColor: '#2563eb',
    secondaryColor: '#1e2029',
    fontFamily: 'sans',
    sidebarTheme: 'system',
    homeExperience: DEFAULT_HOME_EXPERIENCE,
};

const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
    previewEnabled: true,
    previewWriteBlock: true,
    goLiveEnabled: false,
    uiRevampEnabled: true,
    smartBuyingV2Enabled: true,
    integrationsEnabled: false,
    approvedCatalogueEnforced: false,
};

const DEFAULT_MARGIN_THRESHOLDS: MarginThresholds = {
    defaultPercent: 25,
    standard: 25,
    contract: 20,
    customerSpecific: 20,
    promotional: 15,
    customerGroup: 25,
};

const loadDevelopmentFixtures = async (): Promise<DevelopmentFixtures | null> => {
    return null;
};

const normalizeBranding = (value?: Partial<AppBranding> | null): AppBranding => {
    const rawAppName = value?.appName?.trim();
    const appName = (!rawAppName || rawAppName.toLowerCase() === 'mercerflow') ? 'ProcureFlow' : rawAppName;
    const rawLogoUrl = value?.logoUrl?.trim();
    const logoUrl = (rawLogoUrl && !rawLogoUrl.toLowerCase().includes('spl') && !rawLogoUrl.toLowerCase().includes('mercer')) ? rawLogoUrl : '';
    return {
        appName,
        logoUrl,
        primaryColor: value?.primaryColor || DEFAULT_BRANDING.primaryColor,
        secondaryColor: value?.secondaryColor || DEFAULT_BRANDING.secondaryColor,
        fontFamily: value?.fontFamily || DEFAULT_BRANDING.fontFamily,
        sidebarTheme: value?.sidebarTheme || DEFAULT_BRANDING.sidebarTheme,
        homeExperience: {
            ...DEFAULT_HOME_EXPERIENCE,
            ...(value?.homeExperience || {}),
        },
    };
};

type DbUserAuthRow = {
  id: string;
  name: string;
  email: string;
  role_id: UserRole;
  avatar: string;
  job_title?: string;
  status?: User['status'];
  created_at?: string;
  site_ids?: string[];
  department?: string;
  approval_reason?: string;
  preferences?: UserPreferences;
  user_roles?: { role_id: UserRole }[];
};

const getAssignedRoleIds = (user?: Pick<User, 'role' | 'realRole' | 'roleIds'> | null): UserRole[] => {
    if (!user) return [];
    return Array.from(new Set([
        user.realRole,
        user.role,
        ...(user.roleIds || [])
    ].filter(Boolean) as UserRole[]));
};

const userHasAssignedRole = (user: Pick<User, 'role' | 'realRole' | 'roleIds'> | null | undefined, roleId: UserRole): boolean => (
    getAssignedRoleIds(user).includes(roleId)
);

const validTheme = (value: unknown): UserPreferences['theme'] | undefined =>
    value === 'light' || value === 'dark' ? value : undefined;

const pendingThemeKey = (subject: string) => 'procureflow:pending-theme:' + subject;

function readBrowserTheme(key: string) {
    try { return validTheme(localStorage.getItem(key)); }
    catch { return undefined; }
}

function rememberBrowserTheme(key: string, value: UserPreferences['theme'] | null) {
    try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
    } catch {
        // The account preference and the in-memory choice still work if storage is blocked.
    }
}

const mapAuthUserRow = (row: DbUserAuthRow): User => {
    const roleIds = getAssignedRoleIds({
        role: row.role_id,
        realRole: row.role_id,
        roleIds: (row.user_roles || []).map(role => role.role_id)
    });

    return {
        id: row.id,
        name: row.name,
        email: row.email,
        role: row.role_id,
        realRole: row.role_id,
        roleIds,
        avatar: row.avatar,
        jobTitle: row.job_title,
        status: row.status,
        createdAt: row.created_at,
        siteIds: row.site_ids || [],
        department: row.department,
        approvalReason: row.approval_reason,
        preferences: row.preferences
    };
};

// Helper to get raw site filter from localStorage or user defaults
const getInitialSiteIds = (): string[] => {
    try {
        const stored = localStorage.getItem('activeSiteIds');
        if (stored) {
            const parsed = JSON.parse(stored);
            return Array.isArray(parsed) ? parsed : [];
        }
        // Fallback for migration: check old key
        const oldSingle = localStorage.getItem('activeSiteId');
        if (oldSingle && oldSingle !== 'null') return [oldSingle];
        return [];
    } catch {
        return [];
    }
};

const isLocalQaMode = (): boolean => {
    if (typeof globalThis.window !== 'undefined' && localStorage.getItem('pf_test_user')) {
        return false;
    }
    if (!import.meta.env.DEV) return false;
    if (typeof globalThis.window === 'undefined') return false;
    const host = globalThis.location.hostname;
    const isLocalhost = host === 'localhost' || host === '127.0.0.1';
    if (!isLocalhost) return false;

    const params = new URLSearchParams(globalThis.location.search);
    if (params.get('qa') === '0') {
        localStorage.removeItem('pf_qa_mode');
        return false;
    }

    if (params.get('qa') === '1') {
        localStorage.setItem('pf_qa_mode', '1');
        return true;
    }

    const envQaMode = import.meta.env.VITE_QA_MODE === '1';
    if (envQaMode || !isSupabaseConfigured) {
        localStorage.setItem('pf_qa_mode', '1');
        return true;
    }

    return localStorage.getItem('pf_qa_mode') === '1';
};

interface AppContextType {
  currentUser: User | null;
  isAuthenticated: boolean;
  authSessionId: string | null;
  saveFeatureUpdatesPreference: (hidden: boolean) => Promise<boolean>;
  activeSiteIds: string[]; // Multi-site context
  setActiveSiteIds: (ids: string[]) => void;
  siteName: (siteId?: string) => string;
  login: () => Promise<void>;
  logout: (reason?: 'manual' | 'idle') => Promise<void>;
  isLoadingAuth: boolean;
  isPendingApproval: boolean;
  isLoadingData: boolean;

  // User Management
  users: User[];
  roles: RoleDefinition[];
  updateUserRole: (userId: string, role: UserRole) => void;
  updateUserAccess: (userId: string, role: UserRole, roleIds: UserRole[], siteIds: string[]) => Promise<void>;
  addUser: (user: User, shouldSendInvite?: boolean) => Promise<void>;
  archiveUser: (userId: string) => Promise<void>;
  reinstateUser: (userId: string) => Promise<void>;
  permissions: Permission[];
  hasPermission: (permissionId: PermissionId) => boolean;
  createRole: (role: RoleDefinition) => Promise<void>;
  updateRole: (role: RoleDefinition) => Promise<void>;
  deleteRole: (roleId: string) => Promise<void>;
  isUserAdmin: () => boolean;
  canApproveAmount: (amount: number) => boolean;
  canCreateOrderAmount: (amount: number) => boolean;
  canReceiveOrder: (po: PORequest) => boolean;
  canApproveOrder: (po: PORequest) => boolean;
  getUserAuthorityLimits: () => {
      maxApprovalLimit: number;
      maxOrderLimit: number;
      siteScopeMode: 'ALL' | 'ASSIGNED' | 'REGIONAL';
      enforceSod: boolean;
  };

  
  // Teams Integration
  teamsWebhookUrl: string;
  updateTeamsWebhook: (url: string) => Promise<void>;

  // Inbound Email Integration
  inboundEmailAddress: string;
  updateInboundEmailAddress: (email: string) => Promise<void>;

  reloadData: (silent?: boolean, force?: boolean) => Promise<void>;

  // Theme & Branding
  theme: 'light' | 'dark';
  setTheme: (theme: 'light' | 'dark') => void;
  branding: AppBranding;
  updateBranding: (branding: AppBranding) => Promise<void>;

  pos: PORequest[];
  stockPos: PORequest[];
  isStockReady: boolean;
  allPos: PORequest[];
  focusLinkedRequest: (id: string | undefined) => () => void;
  linkedRequestLoading: boolean;
  suppliers: Supplier[];
  items: Item[];
  sites: Site[];
  userSites: Site[]; // Sites the current user has access to (admins see all)
  catalog: SupplierCatalogItem[];
  stockSnapshots: SupplierStockSnapshot[];

  // Automated email ingestion queue
  emailIngestionQueue: EmailIngestionQueueItem[];
  refreshEmailIngestionQueue: (forcePollMailbox?: boolean) => Promise<{ success: boolean; enqueued?: number; messages?: number; error?: string } | void>;
  updateEmailIngestionItem: (id: string, patch: Partial<EmailIngestionQueueItem>) => Promise<void>;
  claimEmailIngestionItem: (id: string) => Promise<boolean>;
  downloadInboxAttachment: (storagePath: string) => Promise<Blob>;

  // Master Product / Mapping / Availability
  mappings: SupplierProductMap[];
  mappingRefreshError: string | null;
  mappingSyncPending: boolean;
  retryMappingRefresh: () => Promise<boolean>;
  availability: ProductAvailability[];
  importMasterProducts: (newItems: Partial<Item>[], archiveMissing?: boolean) => Promise<{ created: number; updated: number; deactivated: number; skipped: number }>;
  generateMappings: () => Promise<MappingMutationResult>;
  updateMapping: (map: SupplierProductMap) => Promise<MappingMutationResult>;
  refreshAvailability: (snapshotsOverride?: SupplierStockSnapshot[], mappingsOverride?: SupplierProductMap[]) => Promise<void>;
  runDataBackfill: () => Promise<void>;
  
  // Admin / Workflow / Notifications
  workflowSteps: WorkflowStep[];
  updateWorkflowStep: (step: WorkflowStep) => Promise<void>;
  addWorkflowStep: (step: WorkflowStep) => Promise<void>;
  deleteWorkflowStep: (id: string) => Promise<void>;

  notificationRules: NotificationRule[];
  upsertNotificationRule: (rule: NotificationRule) => Promise<void>;
  deleteNotificationRule: (id: string) => Promise<void>;

  // Real-Time Notification System
  notifications: EnhancedAppNotification[];
  unreadNotificationCount: number;
  isNotificationDrawerOpen: boolean;
  setIsNotificationDrawerOpen: (open: boolean) => void;
  isNotificationPrefsOpen: boolean;
  setIsNotificationPrefsOpen: (open: boolean) => void;
  refreshNotifications: () => Promise<void>;
  notificationPopups: EnhancedAppNotification[];
  dismissNotificationPopup: (id: string) => void;
  triggerNotificationPopup: (notif: EnhancedAppNotification) => void;
  
  // Core Actions
  createPO: (po: PORequest) => Promise<boolean>;
  saveDraftPO: (po: PORequest) => Promise<boolean>;
  submitDraftPO: (poId: string) => Promise<void>;
  updatePendingPO: (poId: string, updates: { customerName?: string; reasonForRequest?: 'Depletion' | 'New Customer' | 'Other'; comments?: string; concurRequestNumber?: string; concurPoNumber?: string; siteId?: string; lines: POLineItem[]; }) => Promise<void>;
  updatePOStatus: (poId: string, status: POStatus, event: ApprovalEvent) => void;
  reReservePOStock: (poId: string, approverName?: string) => Promise<void>;
  updatePOsNeedByDate: (poIds: string[], needByDate: string) => Promise<void>;
  updatePOLinesNeedByDate: (poId: string, lineUpdates: { lineId: string; needByDate: string }[]) => Promise<void>;
  linkConcurRequest: (poId: string, concurRequestNumber: string) => void;
  linkConcurPO: (poId: string, concurPoNumber: string) => void;
  addDelivery: (poId: string, delivery: DeliveryHeader, closedLineIds?: string[], newLines?: POLineItem[]) => Promise<void>;
  
  // User Actions
  updateProfile: (profile: Partial<User>) => Promise<void>;
  switchRole: (roleId: UserRole) => void;
  
  // Finance Actions
  updateFinanceInfo: (poId: string, deliveryId: string, lineId: string, updates: Partial<DeliveryLineItem>) => void;
  
  // Settings / Stock Methods
  addSnapshot: (snapshot: SupplierStockSnapshot) => void;
  importStockSnapshot: (supplierId: string, date: string, snapshots: SupplierStockSnapshot[]) => Promise<void>;
  updateCatalogItem: (item: SupplierCatalogItem) => Promise<void>;
  upsertProductMaster: (items: Partial<Item>[], archiveMissing?: boolean) => Promise<{ created: number; updated: number; deactivated: number; skipped: number }>;
  
  // Catalog Management
  attributeOptions: AttributeOption[];
  getAttributeOptions: (type?: string) => Promise<AttributeOption[]>;
  upsertAttributeOption: (option: Partial<AttributeOption>) => Promise<void>;
  deleteAttributeOption: (id: string) => Promise<void>;

  // New Admin Capabilities
  getItemFieldRegistry: () => Promise<unknown[]>;
  sendWelcomeEmail: (toEmail: string, name: string, siteIdOverride?: string) => Promise<boolean>;
  resendWelcomeEmail: (email: string, name: string, siteId?: string) => Promise<boolean>;
  getDirectoryService: () => Promise<DirectoryService | null>;


  runAutoMapping: (supplierId: string) => Promise<AutoMappingResult>;
  deletePO: (id: string) => Promise<void>;
  getMappingQueue: (supplierId?: string) => Promise<SupplierProductMap[]>;
  deleteMapping: (id: string) => Promise<MappingMutationResult>;
  syncItemsFromSnapshots: (supplierId?: string) => Promise<{ updated: number }>;
  getAuditLogs: (filters?: { startDate?: string, endDate?: string, userId?: string, actionType?: string }) => Promise<SystemAuditLog[]>;
  logAction: (actionType: string, summary: Record<string, unknown>, details?: Record<string, unknown>) => Promise<void>;
  searchDirectory: (query: string, siteIdOverride?: string) => Promise<unknown[]>;

  // Misc
  getEffectiveStock: (itemId: string, supplierId: string) => number;
  getStockBreakdown: (itemId: string, supplierId: string) => StockBreakdown;
  checkReservationExpiries: () => Promise<void>;

  // Item Master CRUD
  addItem: (item: Item) => Promise<void>;
  updateItem: (item: Item, updatePrice?: boolean) => Promise<void>;
  deleteItem: (itemId: string) => Promise<void>;
  archiveItem: (itemId: string) => Promise<void>;
  reactivateItem: (itemId: string) => Promise<void>;

  // Supplier CRUD
  addSupplier: (s: Supplier) => Promise<void>;
  updateSupplier: (s: Supplier) => Promise<void>;
  deleteSupplier: (id: string) => Promise<void>;

  // Site CRUD
  addSite: (s: Site) => Promise<void>;
  updateSite: (s: Site) => Promise<void>;
  deleteSite: (id: string) => Promise<void>;

  // Feature Flags
  featureFlags: FeatureFlags;
  updateFeatureFlag: (key: keyof FeatureFlags, value: boolean) => Promise<void>;

  // Margin Thresholds
  marginThresholds: MarginThresholds;
  updateMarginThresholds: (thresholds: Partial<MarginThresholds>) => Promise<void>;

  // Report Caching
  cachedReports: Record<string, unknown[] | null>;
  cachedRunTimes: Record<string, string | null>;
  setReportCache: (report: string, data: unknown[]) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider = ({ children }: { children?: ReactNode }) => {
  const qaMode = isLocalQaMode();
  const [users, setUsers] = useState<User[]>([]);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [, setSessionRoleOverride] = useState<UserRole | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [authSessionId, setAuthSessionId] = useState<string | null>(null);
  
  // Updated Multi-Site State
  const [activeSiteIds, _setActiveSiteIds] = useState<string[]>(getInitialSiteIds());
  
  const [isLoadingAuth, setIsLoadingAuth] = useState(true);
  const [isPendingApproval, setIsPendingApproval] = useState(false);
  const [isLoadingData, setIsLoadingData] = useState(true);
  
  const [roles, setRoles] = useState<RoleDefinition[]>([]);
  const [featureFlags, setFeatureFlags] = useState<FeatureFlags>(DEFAULT_FEATURE_FLAGS);

  const [marginThresholds, setMarginThresholds] = useState<MarginThresholds>(DEFAULT_MARGIN_THRESHOLDS);

  // Report Caching State
  const [cachedReports, setCachedReports] = useState<Record<string, unknown[] | null>>({
    OUTSTANDING_DELIVERIES: null,
    ALL_DELIVERIES: null,
    DELIVERY_VARIANCE: null,
    FINANCE_SUMMARY: null,
    PO_STATUS: null,
    DELIVERY_RECONCILIATION: null,
    ITEM_REQUEST_HISTORY: null
  });
  const [cachedRunTimes, setCachedRunTimes] = useState<Record<string, string | null>>({
    OUTSTANDING_DELIVERIES: null,
    ALL_DELIVERIES: null,
    DELIVERY_VARIANCE: null,
    FINANCE_SUMMARY: null,
    PO_STATUS: null,
    DELIVERY_RECONCILIATION: null,
    ITEM_REQUEST_HISTORY: null
  });

  const setReportCache = useCallback((report: string, data: unknown[]) => {
    setCachedReports(prev => ({ ...prev, [report]: data }));
    setCachedRunTimes(prev => ({ ...prev, [report]: new Date().toLocaleTimeString() }));
  }, []);

  // Auth Config is now managed in the backend (env vars/Azure)

  const authenticatedSubjectRef = React.useRef<string | null>(null);
  const pendingThemesRef = React.useRef(new Map<string, UserPreferences['theme']>());
  const themeWriteQueueRef = React.useRef(Promise.resolve());
  const [theme, _setTheme] = useState<UserPreferences['theme']>(() => readBrowserTheme('app-theme') ?? 'dark');

  const persistAccountTheme = (subject: string, selected: UserPreferences['theme']) => {
      themeWriteQueueRef.current = themeWriteQueueRef.current.then(async () => {
          if (authenticatedSubjectRef.current !== subject || pendingThemesRef.current.get(subject) !== selected) return;
          const { data, error } = await supabase.auth.updateUser({ data: { procureflowTheme: selected } });
          if (error) throw error;
          if (data.user?.id === subject && data.user.user_metadata?.procureflowTheme === selected &&
              pendingThemesRef.current.get(subject) === selected) {
              pendingThemesRef.current.delete(subject);
              rememberBrowserTheme(pendingThemeKey(subject), null);
          }
      }).catch(error => {
          // Keep the user's local choice while the account write is unavailable.
          console.error('Unable to save account theme', error);
      });
  };

  const savePreferences = async (updates: Partial<UserPreferences>) => {
      if (!currentUser) return;
      
      const currentPrefs = currentUser.preferences || { theme, activeSiteIds };
      const newPrefs = { ...currentPrefs, ...updates };

      try {
          const { error } = await supabase
              .from('users')
              .update({ preferences: newPrefs })
              .eq('id', currentUser.id);
          
          if (error) throw error;
          
          setCurrentUser(prev => prev ? ({ ...prev, preferences: newPrefs }) : null);
      } catch (e) {
          console.error("Auth: Failed to persist preferences", e);
      }
  };

  const setTheme = (newTheme: UserPreferences['theme']) => {
      _setTheme(newTheme);
      rememberBrowserTheme('app-theme', newTheme);
      const subject = authenticatedSubjectRef.current;
      if (subject) {
          pendingThemesRef.current.set(subject, newTheme);
          rememberBrowserTheme(pendingThemeKey(subject), newTheme);
          persistAccountTheme(subject, newTheme);
      }
  };

  // Branding State
  const [branding, setBranding] = useState<AppBranding>(() => {
      const saved = localStorage.getItem('app-branding');
      if (saved) {
          try {
              return normalizeBranding(JSON.parse(saved));
          } catch {
              return DEFAULT_BRANDING;
          }
      }
      return DEFAULT_BRANDING;
  });

  const persistSessionActivity = useCallback((userId: string, force = false) => {
      if (qaMode || !userId) return;

      const now = Date.now();
      if (!force && now - lastSessionActivityWriteRef.current < SESSION_ACTIVITY_WRITE_THROTTLE_MS) {
          return;
      }

      lastSessionActivityWriteRef.current = now;
      lastSessionActivityRef.current = now;
      setIdleSecondsRemaining(null);

      try {
          localStorage.setItem(getSessionActivityStorageKey(userId), String(now));
      } catch (error) {
          console.warn('Session: Failed to persist activity timestamp.', error);
      }
  }, [qaMode]);

  const markSessionActivity = useCallback((force = false) => {
      const userId = currentUserRef.current?.id;
      if (!userId) return;
      persistSessionActivity(userId, force);
  }, [persistSessionActivity]);

  // Data State
  const [listedPos, setPos] = useState<PORequest[]>([]);
  const [linkedRequestId, setLinkedRequestId] = useState<string | null>(null);
  const [linkedRequestResult, setLinkedRequestResult] = useState<{ key: string; po: PORequest | null } | null>(null);
  const [linkedRequestRefresh, refreshLinkedRequest] = useState(0);
  const focusLinkedRequest = useCallback((id: string | undefined) => {
      const validId = validLinkedRequestId(id);
      setLinkedRequestId(validId);
      return () => setLinkedRequestId(current => current === validId ? null : current);
  }, []);
  const [stockPos, setStockPos] = useState<PORequest[]>([]);
  const [isStockReady, setIsStockReady] = useState(false);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [sites, setSites] = useState<Site[]>([]);
  const [catalog, setCatalog] = useState<SupplierCatalogItem[]>([]);
  const [stockSnapshots, setStockSnapshots] = useState<SupplierStockSnapshot[]>([]);
  const [emailIngestionQueue, setEmailIngestionQueue] = useState<EmailIngestionQueueItem[]>([]);
  
  // New State
  const [rawMappings, setMappings] = useState<SupplierProductMap[]>([]);
  const [mappingRefreshError, setMappingRefreshError] = useState<string | null>(null);
  const [mappingSyncPending, setMappingSyncPending] = useState(false);
  const pendingMappingSync = React.useRef(new Set<string>());
  const mappings = React.useMemo(() => mappingRefreshError ? [] : enrichSupplierMappings(rawMappings, items), [rawMappings, items, mappingRefreshError]);
  const [availability, setAvailability] = useState<ProductAvailability[]>([]);
  const [attributeOptions, setAttributeOptions] = useState<AttributeOption[]>([]);

  // Admin Data State
  const [workflowSteps, setWorkflowSteps] = useState<WorkflowStep[]>([]);
  const [notificationRules, setNotificationRules] = useState<NotificationRule[]>([]);
  const [teamsWebhookUrl, setTeamsWebhookUrl] = useState('');
  const [inboundEmailAddress, setInboundEmailAddress] = useState('reports@procureflow.com');
  const [idleSecondsRemaining, setIdleSecondsRemaining] = useState<number | null>(null);

  // Real-Time In-App Notifications State
  const [notifications, setNotifications] = useState<EnhancedAppNotification[]>([]);
  const [notificationPopups, setNotificationPopups] = useState<EnhancedAppNotification[]>([]);
  const [isNotificationDrawerOpen, setIsNotificationDrawerOpen] = useState(false);
  const [isNotificationPrefsOpen, setIsNotificationPrefsOpen] = useState(false);

  const unreadNotificationCount = React.useMemo(() => {
    return notifications.filter(n => !n.is_read).length;
  }, [notifications]);

  const dismissNotificationPopup = useCallback((id: string) => {
    setNotificationPopups(prev => prev.filter(p => p.id !== id));
  }, []);

  const triggerNotificationPopup = useCallback((notif: EnhancedAppNotification) => {
    setNotificationPopups(prev => {
      if (prev.some(p => p.id === notif.id || (p.title === notif.title && p.message === notif.message))) return prev;
      return [notif, ...prev].slice(0, 3);
    });
  }, []);

  const refreshNotifications = useCallback(async () => {
    if (!currentUser?.id) return;
    try {
      const data = await notificationEngineService.getUserNotifications(currentUser.id);
      setNotifications(data);
    } catch (e) {
      console.warn('Failed to refresh user notifications:', e);
    }
  }, [currentUser?.id]);

  useEffect(() => {
    if (!currentUser?.id) {
      setNotifications([]);
      setNotificationPopups([]);
      realtimeNotificationService.unsubscribe();
      return;
    }

    refreshNotifications();
    siteApprovalIntegrationService.getLiveWorkflows().then(setSiteWorkflows).catch(() => {});
    realtimeNotificationService.subscribe(currentUser.id, (newNotif) => {
      setNotifications(prev => [newNotif, ...prev.filter(n => n.id !== newNotif.id)]);
      triggerNotificationPopup(newNotif);
    });

    return () => {
      realtimeNotificationService.unsubscribe();
    };
  }, [currentUser?.id, refreshNotifications, triggerNotificationPopup]);

  const currentUserRef = React.useRef<User | null>(currentUser);
  const rolesRef = React.useRef<RoleDefinition[]>(roles);
  const sessionRoleOverrideRef = React.useRef<UserRole | null>(null);
  const logoutReasonRef = React.useRef<'manual' | 'idle' | null>(null);
  const logoutInProgressRef = React.useRef(false);
  const lastSessionActivityRef = React.useRef(Date.now());
  const lastSessionActivityWriteRef = React.useRef(0);

  const isEffectiveAdminUser = (user?: User | null): boolean => {
      if (!user) return false;
      const overrideRole = sessionRoleOverrideRef.current;
      if (overrideRole) {
          if (overrideRole === 'ADMIN') return true;
          const overrideDef = (rolesRef.current || []).find(r => r.id === overrideRole);
          return !!overrideDef && (overrideDef.permissions?.includes('manage_settings') || overrideDef.permissions?.includes('manage_roles'));
      }
      if (userHasAssignedRole(user, 'ADMIN')) return true;
      const assignedRoleIds = getAssignedRoleIds(user);
      return (rolesRef.current || []).some(r => assignedRoleIds.includes(r.id) && (r.permissions?.includes('manage_settings') || r.permissions?.includes('manage_roles')));
  };

  useEffect(() => {
      currentUserRef.current = currentUser;
  }, [currentUser]);

  useEffect(() => {
      rolesRef.current = roles;
  }, [roles]);

  const setRoleOverride = useCallback((roleId: UserRole | null) => {
      sessionRoleOverrideRef.current = roleId;
      setSessionRoleOverride(roleId);
  }, []);

  const clearRoleOverride = useCallback(() => {
      setRoleOverride(null);
  }, [setRoleOverride]);

  const applySessionRoleOverride = useCallback((user: User): User => {
      const realRole = user.realRole || user.role;
      const overrideRole = sessionRoleOverrideRef.current;

      if (!userHasAssignedRole(user, 'ADMIN')) {
          if (overrideRole) clearRoleOverride();
          return { ...user, realRole, role: realRole };
      }

      const knownRoles = rolesRef.current;
      const hasValidOverride = !!overrideRole && (
          knownRoles.length === 0 || knownRoles.some(role => role.id === overrideRole)
      );

      if (!hasValidOverride) {
          if (overrideRole) clearRoleOverride();
          return { ...user, realRole, role: realRole };
      }

      return { ...user, realRole, role: overrideRole };
  }, [clearRoleOverride]);

  useEffect(() => {
      const overrideRole = sessionRoleOverrideRef.current;
      if (!overrideRole || roles.length === 0) return;

      if (!roles.some(role => role.id === overrideRole)) {
          clearRoleOverride();
          setCurrentUser(prev => {
              if (!prev) return prev;
              const realRole = prev.realRole || prev.role;
              return userHasAssignedRole(prev, 'ADMIN') ? { ...prev, role: realRole, realRole } : prev;
          });
      }
  }, [roles, clearRoleOverride]);

  useEffect(() => {
      if (!currentUser) return;
      if (!userHasAssignedRole(currentUser, 'ADMIN') && sessionRoleOverrideRef.current) {
          clearRoleOverride();
      }
  }, [currentUser?.realRole, currentUser?.role, currentUser?.roleIds, clearRoleOverride]);

  // --- Active Site Logic (Multi) ---
    const setActiveSiteIds = (ids: string[]) => {
        // SECURITY: Validate that non-admin users can only select sites they have access to
        let validatedIds = ids;
        const assignedRoleIds = sessionRoleOverrideRef.current ? [currentUser?.role] : getAssignedRoleIds(currentUser);
        const hasAllSites = isEffectiveAdminUser(currentUser) || (roles || []).some(r => assignedRoleIds.includes(r.id) && r.siteScopeMode === 'ALL');
        if (currentUser && !hasAllSites && currentUser.siteIds && currentUser.siteIds.length > 0) {
            validatedIds = ids.filter(id => currentUser.siteIds.includes(id));
        }

        // Only update if changed
        if (JSON.stringify(validatedIds) === JSON.stringify(activeSiteIds)) return;

        _setActiveSiteIds(validatedIds);
        localStorage.setItem('activeSiteIds', JSON.stringify(validatedIds));
        // Also cleanup old key
        localStorage.removeItem('activeSiteId');

        // Persist to DB
        savePreferences({ activeSiteIds: validatedIds });
    };

    useEffect(() => {
        if (!isAuthenticated) return;
        if (activeSiteIds.length > 0) return;
        const hasStoredActiveSiteSelection = localStorage.getItem('activeSiteIds') !== null;
        if (hasStoredActiveSiteSelection) return;
        
        if (qaMode) {
            const availableSiteIds = sites.map(s => s.id);
            const allowedSiteIds = isEffectiveAdminUser(currentUser)
                ? availableSiteIds
                : currentUser?.siteIds?.length
                    ? currentUser.siteIds
                    : availableSiteIds;
            const defaults = sites.length > 0 
                ? sites.filter(s => allowedSiteIds.includes(s.id)).slice(0, 3).map(s => s.id) 
                : allowedSiteIds;
            _setActiveSiteIds(defaults);
            localStorage.setItem('activeSiteIds', JSON.stringify(defaults));
            return;
        }

        // For non-admins, auto-select all assigned sites if none are active
        if (currentUser && !isEffectiveAdminUser(currentUser) && currentUser.siteIds && currentUser.siteIds.length > 0) {
             _setActiveSiteIds([...currentUser.siteIds]);
             localStorage.setItem('activeSiteIds', JSON.stringify(currentUser.siteIds));
             // Persist this default to the user profile
             savePreferences({ activeSiteIds: currentUser.siteIds });
        }
        
        // For admins, default to the first site if none are selected to avoid "no data" view
        if (currentUser && isEffectiveAdminUser(currentUser) && sites.length > 0) {
             _setActiveSiteIds([sites[0].id]);
             localStorage.setItem('activeSiteIds', JSON.stringify([sites[0].id]));
             savePreferences({ activeSiteIds: [sites[0].id] });
        }
    }, [qaMode, activeSiteIds.length, isAuthenticated, currentUser, sites]);

    useEffect(() => {
        if (!isAuthenticated || !currentUser || isEffectiveAdminUser(currentUser)) return;
        if (!currentUser.siteIds || currentUser.siteIds.length === 0) {
            if (activeSiteIds.length > 0) {
                _setActiveSiteIds([]);
                localStorage.setItem('activeSiteIds', JSON.stringify([]));
                savePreferences({ activeSiteIds: [] });
            }
            return;
        }

        const validatedIds = activeSiteIds.filter(id => currentUser.siteIds.includes(id));
        if (validatedIds.length !== activeSiteIds.length) {
            _setActiveSiteIds(validatedIds);
            localStorage.setItem('activeSiteIds', JSON.stringify(validatedIds));
            savePreferences({ activeSiteIds: validatedIds });
        }
    }, [activeSiteIds, currentUser, isAuthenticated]);

    // --- Computed: Sites the current user has access to ---
    const userSites = React.useMemo(() => {
        if (!currentUser) return [];
        // Admins see all sites
        if (isEffectiveAdminUser(currentUser)) return sites;
        // Roles with siteScopeMode === 'ALL' see all sites
        const assignedRoleIds = sessionRoleOverrideRef.current
            ? [currentUser.role]
            : getAssignedRoleIds(currentUser);
        const hasAllSites = roles.some(r => assignedRoleIds.includes(r.id) && r.siteScopeMode === 'ALL');
        if (hasAllSites) return sites;
        // Non-admins only see their assigned sites
        if (currentUser.siteIds && currentUser.siteIds.length > 0) {
            return sites.filter(s => currentUser.siteIds.includes(s.id));
        }
        return [];
    }, [currentUser, sites, roles]);

    // --- Helper for Site Name ---
    const siteName = useCallback((siteId?: string) => {
        if (!siteId) return 'Unknown Site';
        const site = sites.find(s => s.id === siteId);
        return site ? site.name : 'Unknown Site';
    }, [sites]);

    // The Sydney Teams link may open a single authorized requisition while a different
    // site filter is selected. Never enlarge the list query or change saved preferences.
    const linkedRequestKey = isAuthenticated && !isPendingApproval && authSessionId && currentUser
        && linkedRequestId && !activeSiteIds.includes(SYDNEY_APPROVAL_SITE_ID)
        && (currentUser.siteIds?.includes(SYDNEY_APPROVAL_SITE_ID) || userSites.some(s => s.id === SYDNEY_APPROVAL_SITE_ID))
        ? `${authSessionId}:${currentUser.id}:${linkedRequestId}`
        : null;
    useEffect(() => {
        if (!linkedRequestKey || !linkedRequestId) {
            setLinkedRequestResult(null);
            return;
        }
        const controller = new AbortController();
        const finish = (row?: PORequest) => {
            if (controller.signal.aborted) return;
            const po = row?.id === linkedRequestId && row.siteId === SYDNEY_APPROVAL_SITE_ID ? row : null;
            setLinkedRequestResult({ key: linkedRequestKey, po });
        };
        // The signed-in Supabase client's existing SELECT RLS also governs this narrow query.
        void db.getPOs([SYDNEY_APPROVAL_SITE_ID], { id: linkedRequestId, signal: controller.signal })
            .then(rows => finish(rows[0]), () => finish());
        return () => controller.abort();
    }, [linkedRequestId, linkedRequestKey, linkedRequestRefresh]);
    const linkedRequestLoading = !!linkedRequestKey && linkedRequestResult?.key !== linkedRequestKey;
    const focusedRequest = linkedRequestKey && linkedRequestResult?.key === linkedRequestKey ? linkedRequestResult.po : null;
    const pos = React.useMemo(() => focusedRequest && !listedPos.some(po => po.id === focusedRequest.id)
        ? [...listedPos, focusedRequest] : listedPos, [listedPos, focusedRequest]);

    // --- Data Filtering based on Active Site ---
    const filteredPos = React.useMemo(() => {
        if (!activeSiteIds.length) return []; // STRICT: No sites selected = No data
        return pos.filter(p => activeSiteIds.includes(p.siteId));
    }, [pos, activeSiteIds]);

  const hydrateDevelopmentData = useCallback((fixtures: DevelopmentFixtures) => {
      setUsers([...fixtures.users]);
      setSites([...fixtures.sites]);
      setSuppliers([...fixtures.suppliers]);
      setItems([...fixtures.items]);
      setCatalog([...fixtures.catalog]);
      setStockSnapshots([...fixtures.stockSnapshots]);
      setPos([...fixtures.pos]);
      setStockPos([...fixtures.pos]);
      setIsStockReady(true);
      setWorkflowSteps([...fixtures.workflowSteps]);
      setNotificationRules([...fixtures.notificationRules]);
      setMappings([]);
      setAvailability([]);
      setTeamsWebhookUrl('');
      setInboundEmailAddress('reports@procureflow.com');
      setAttributeOptions([]);
      setFeatureFlags(DEFAULT_FEATURE_FLAGS);
      setMarginThresholds(DEFAULT_MARGIN_THRESHOLDS);
  }, []);

  const startDevelopmentSession = useCallback(async () => {
      const fixtures = await loadDevelopmentFixtures();
      if (!fixtures) {
          setIsLoadingAuth(false);
          setIsLoadingData(false);
          return false;
      }

      hydrateDevelopmentData(fixtures);
      setRoles([...fixtures.roles]);
      clearRoleOverride();
      resetSessionLinenFact();
      setCurrentUser(fixtures.adminUser);
      setAuthSessionId('development-session');
      setIsAuthenticated(true);
      setIsPendingApproval(false);
      setIsLoadingAuth(false);
      setIsLoadingData(false);
      return true;
  }, [clearRoleOverride, hydrateDevelopmentData]);

  // Data Loading
  const lastFetchTime = React.useRef<number>(0);
  const inFlightReloadRef = React.useRef<Promise<void> | null>(null);
  const deliverySubmitLocksRef = React.useRef<Set<string>>(new Set());
  const reloadData = useCallback(async (silent: boolean = false, force: boolean = false) => {

        if (qaMode) {
            const fixtures = await loadDevelopmentFixtures();
            if (fixtures) {
                setRoles([...fixtures.roles]);
                hydrateDevelopmentData(fixtures);
                if (!silent) setIsLoadingData(false);
                return;
            }
        }

        // Smart Sync Check
        const now = Date.now();
        // If silent (smart) sync and data is fresh (< 5 mins), skip
        if (silent && !force && (now - lastFetchTime.current < 5 * 60 * 1000)) {
            console.log("Data is fresh, skipping reload.");
            return;
        }

        if (!force && inFlightReloadRef.current) {
            return inFlightReloadRef.current;
        }

        const runReload = async () => {
            // Helper for resilience
            async function safeFetch<T>(promise: Promise<T>, fallback: T, label: string): Promise<T> {
                try {
                    return await promise;
                } catch (e) {
                    console.warn(`Failed to load ${label}:`, e);
                    return fallback;
                }
            }

            if (!silent && !currentUserRef.current) setIsLoadingData(true);
            try {
                const fetchedRoles = rolesRef.current.length > 0
                    ? null
                    : await safeFetch(db.getRoles(), [], 'roles');
                const effectiveRoles = fetchedRoles ?? rolesRef.current;
                const activeUser = currentUserRef.current;
                const assignedRoleIds = activeUser
                    ? (sessionRoleOverrideRef.current ? [activeUser.role] : getAssignedRoleIds(activeUser))
                    : [];
                const canViewIngestionQueue = Boolean(activeUser) && (
                    isEffectiveAdminUser(activeUser) ||
                    effectiveRoles.some(r =>
                        assignedRoleIds.includes(r.id) &&
                        (r.permissions.includes('manage_items') || r.permissions.includes('view_reports'))
                    )
                );

                // Parallel fetch with individual error handling
                const [
                    latestRoles,
                    fetchedUsers,
                    fetchedSites,
                    fetchedSuppliers,
                    fetchedItems,
                    fetchedCatalog,
                    fetchedSnapshots,
                    fetchedPos,
                    fetchedSteps,
                    fetchedNotifs,
                    fetchedMappings,
                    fetchedAvailability,
                    fetchedTeamsUrl,
                    fetchedInboundEmail,
                    fetchedBranding,
                    fetchedOptions,
                    fetchedFeatureFlags,
                    fetchedMarginThresholds,
                    fetchedEmailQueue,
                    fetchedStockPos
                ] = await Promise.all([
                    fetchedRoles ? Promise.resolve(fetchedRoles) : safeFetch(db.getRoles(), [], 'roles'),
                    safeFetch(db.getUsers(), [], 'users'),
                    safeFetch(db.getSites(), [], 'sites'),
                    safeFetch(db.getSuppliers(), [], 'suppliers'),
                    safeFetch(db.getItems(), [], 'items'),
                    safeFetch(db.getCatalog(), [], 'catalog'),
                    safeFetch(db.getStockSnapshots(), [], 'snapshots'),
                    safeFetch(db.getPOs(activeSiteIds), [], 'pos'), // Filter by multiple sites
                    safeFetch(db.getWorkflowSteps(), [], 'workflowSteps'),
                    safeFetch(db.getNotificationRules(), [], 'notifications'),
                    safeFetch(db.getMappings(), [], 'mappings'),
                    safeFetch(db.getProductAvailability(), [], 'availability'),
                    safeFetch(db.getTeamsConfig(), '', 'teamsConfig'),
                    safeFetch(db.getInboundEmailConfig(), 'reports@procureflow.com', 'inboundEmailConfig'),
                    safeFetch(db.getBranding(), null, 'branding'),
                    safeFetch(db.getAttributeOptions(), [], 'attributeOptions'),
                    safeFetch(db.getFeatureFlags(), DEFAULT_FEATURE_FLAGS, 'featureFlags'),
                    safeFetch(db.getMarginThresholds(), DEFAULT_MARGIN_THRESHOLDS, 'marginThresholds'),
                    canViewIngestionQueue ? safeFetch(db.getEmailIngestionQueue(), [], 'emailQueue') : Promise.resolve([] as EmailIngestionQueueItem[]),
                    safeFetch(db.getStockAllocations(), null, 'supplier-wide allocations')
                ]);

                let finalRoles = latestRoles;
                if (import.meta.env.DEV) {
                    const testUserJson = localStorage.getItem('pf_test_user');
                    if (testUserJson) {
                        try {
                            const raw = JSON.parse(testUserJson) as User & { permissions?: PermissionId[] };
                            if (raw.permissions && raw.role) {
                                const syntheticRole = {
                                    id: raw.role,
                                    name: 'Test Role',
                                    description: '',
                                    permissions: raw.permissions,
                                    isSystem: false
                                };
                                finalRoles = [syntheticRole, ...latestRoles.filter(r => r.id !== raw.role)];
                            }
                        } catch {}
                    }
                }
                setRoles(finalRoles);
                setUsers(fetchedUsers);
                setSites(fetchedSites);
                setSuppliers(fetchedSuppliers);
                setItems(fetchedItems);
                setCatalog(fetchedCatalog);
                setStockSnapshots(fetchedSnapshots);
                setPos(fetchedPos);
                setStockPos(fetchedStockPos || []);
                setIsStockReady(fetchedStockPos !== null);
                setWorkflowSteps(fetchedSteps);
                setNotificationRules(fetchedNotifs);
                setMappings(fetchedMappings);
                setAvailability(fetchedAvailability);
                setTeamsWebhookUrl(fetchedTeamsUrl);
                setInboundEmailAddress(fetchedInboundEmail);
                if (fetchedBranding) setBranding(normalizeBranding(fetchedBranding));
                setAttributeOptions(fetchedOptions);
                if (fetchedFeatureFlags) setFeatureFlags(fetchedFeatureFlags);
                if (fetchedMarginThresholds) setMarginThresholds(fetchedMarginThresholds);
                if (canViewIngestionQueue) setEmailIngestionQueue(fetchedEmailQueue);

                lastFetchTime.current = Date.now();
            } catch (error) {
                console.error("Failed to load data", error);
            } finally {
                if (!silent) setIsLoadingData(false);
                refreshLinkedRequest(value => value + 1);
            }
        };

        const promise = runReload().finally(() => {
            if (inFlightReloadRef.current === promise) {
                inFlightReloadRef.current = null;
            }
        });
        inFlightReloadRef.current = promise;
        return promise;
    }, [activeSiteIds, qaMode, isAuthenticated, currentUser?.id, hydrateDevelopmentData]);

    // Trigger reload when active site changes
    useEffect(() => {
        if (isAuthenticated) {
            reloadData();
        }
    }, [activeSiteIds, isAuthenticated, reloadData]);

    // ... (rest of code)
    
    

    // ... (rest of code)
    
    
  // Auth Initialization
  useEffect(() => {
    let mounted = true;

    // DEV-only: Playwright test auth bypass — must run before QA mode check
    if (import.meta.env.DEV) {
        const testUserJson = localStorage.getItem('pf_test_user');
        if (testUserJson) {
            try {
                const raw = JSON.parse(testUserJson) as User & { permissions?: PermissionId[] };
                const { permissions: perms, ...mockUser } = raw;
                void (async () => {
                    const fixtures = await loadDevelopmentFixtures();
                    if (!mounted) return;
                    if (fixtures) {
                        hydrateDevelopmentData(fixtures);
                    }
                    if (perms) {
                        // Synthesise a role so hasPermission() works without Supabase roles.
                        setRoles([{ id: mockUser.role, name: 'Test Role', description: '', permissions: perms, isSystem: false }]);
                    }
                    setCurrentUser(mockUser as User);
                    setAuthSessionId(localStorage.getItem('pf_test_session_id') || 'development-session');
                    setIsAuthenticated(true);
                    setIsPendingApproval(false);
                    setIsLoadingAuth(false);
                    if (fixtures) {
                        setIsLoadingData(false);
                    } else {
                        await reloadData(false, true);
                    }
                })();
                return () => { mounted = false; };
            } catch {
                // malformed test user — fall through to normal auth
            }
        }
    }

    if (qaMode) {
        void (async () => {
            if (!mounted) return;
            await startDevelopmentSession();
        })();
        return () => {
            mounted = false;
        };
    }

    // Safety timeout to ensure we don't get stuck on loading forever
    const safetyTimeout = setTimeout(() => {
        if (mounted && isLoadingAuth) {
            console.warn("Auth: Safety timeout triggered (30s), forcing load state off.");
            setIsLoadingAuth(false);
        }
    }, 30000); // 30 seconds

    const initializeAuth = () => {
        setIsLoadingAuth(true);
        console.log("Auth: Initializing (Smart-Robust Mode)...");

        // 1. Check for tokens in URL
        const hash = globalThis.location.hash;
        const searchParams = new URLSearchParams(globalThis.location.search);
        const urlError = searchParams.get('error');
        const urlErrorDesc = searchParams.get('error_description');

        if (urlError && mounted) {
            console.error("Auth: URL contains error:", urlError, urlErrorDesc);
            alert(`Sign-in Error: ${urlErrorDesc || urlError}`);
            globalThis.history.replaceState({}, document.title, globalThis.location.pathname);
            setIsLoadingAuth(false);
            return;
        }

        let manualRecoveryTimeout: ReturnType<typeof setTimeout> | undefined;
        const eventTimers = new Set<ReturnType<typeof setTimeout>>();

        const onAuthEvent = (eventType: string, session: Session | null) => {
            if (!mounted) return;
            if (eventType === 'SIGNED_IN' || eventType === 'INITIAL_SESSION') {
                if (session) {
                    globalThis.clearTimeout(manualRecoveryTimeout);
                    queueAuthSession(session);
                } else if (eventType === 'INITIAL_SESSION' && !hash.includes('access_token=')) {
                    setIsLoadingAuth(false);
                }
            } else if (eventType === 'SIGNED_OUT') {
                globalThis.clearTimeout(manualRecoveryTimeout);
                authGeneration++;
                queuedSubject = null;
                authenticatedSubjectRef.current = null;
                console.log("Auth: Signed out");
                clearFeatureUpdatePresentation(sessionStorage);
                setAuthSessionId(null);
                clearRoleOverride();
                resetSessionLinenFact();
                setCurrentUser(null);
                setIsAuthenticated(false);
                setIsPendingApproval(false);
                setIsLoadingAuth(false);
                setIdleSecondsRemaining(null);
                logoutInProgressRef.current = false;

                const logoutReason = logoutReasonRef.current;
                const signedOutUser = currentUserRef.current;
                if (logoutReason === 'idle') {
                    logAction('USER_LOGOUT_IDLE_TIMEOUT', {
                        userId: signedOutUser?.id,
                        email: signedOutUser?.email
                    });
                } else {
                    logAction('USER_LOGOUT', {
                        userId: signedOutUser?.id,
                        email: signedOutUser?.email || session?.user?.email
                    });
                }
                logoutReasonRef.current = null;
            }
        };

        // GoTrue can emit SIGNED_IN while the session lock is held, including on tab resume.
        // Return synchronously so reads and other auth calls never wait on their own lock.
        const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
            if (event !== 'SIGNED_IN' && event !== 'INITIAL_SESSION' && event !== 'SIGNED_OUT') return;
            const timer = globalThis.setTimeout(() => {
                eventTimers.delete(timer);
                onAuthEvent(event, session);
            }, 0);
            eventTimers.add(timer);
        });

        // 3. Manual Token Recovery / Fallback
        // If Supabase doesn't fire SIGNED_IN within 2s and we have a token, force it.
        if (hash && hash.includes('access_token=')) {
            console.log("Auth: OAuth fragment detected. Arming manual recovery...");
            manualRecoveryTimeout = globalThis.setTimeout(async () => {
                if (!mounted || authenticatedSubjectRef.current) return;
                
                console.warn("Auth: Supabase auto-detection timed out. Attempting MANUAL RECOVERY.");
                
                // Parse Hash
                const params = new URLSearchParams(hash.substring(1)); // remove #
                const access_token = params.get('access_token');
                const refresh_token = params.get('refresh_token');

                if (access_token) {
                    try {
                        const { data: { session }, error } = await supabase.auth.setSession({
                            access_token,
                            refresh_token: refresh_token || '',
                        });

                        if (error) throw error;
                        
                        if (session) {
                            console.log("Auth: Manual recovery SUCCESS!", session.user.email);
                            queueAuthSession(session);
                            // Clean URL
                            globalThis.history.replaceState({}, document.title, globalThis.location.pathname);
                        }
                    } catch (e) {
                         console.error("Auth: Manual recovery failed:", e);
                         alert("Authentication failed. Please try signing in again.");
                         setIsLoadingAuth(false);
                    }
                }
            }, 2500); // 2.5s wait
        }

        return () => {
            subscription.unsubscribe();
            globalThis.clearTimeout(manualRecoveryTimeout);
            eventTimers.forEach(timer => globalThis.clearTimeout(timer));
        };
    };

    let authGeneration = 0;
    let queuedSubject: string | null = null;
    let hydration = Promise.resolve();

    const queueAuthSession = (session: Session) => {
        const subject = session.user.id;
        if (!mounted || authenticatedSubjectRef.current === subject || queuedSubject === subject) return;
        queuedSubject = subject;
        const generation = ++authGeneration;
        hydration = hydration.then(async () => {
            if (!mounted || generation !== authGeneration) return;
            await handleUserAuth(session, generation);
            if (generation === authGeneration) queuedSubject = null;
        });
    };

    const handleUserAuth = async (session: Session, generation: number) => {
        const isCurrent = () => mounted && generation === authGeneration;
        setIsLoadingAuth(true);
        try {
            const email = (
                session.user.email || 
                session.user.user_metadata?.preferred_username || 
                session.user.user_metadata?.email || 
                session.user.user_metadata?.custom_claims?.upn || 
                ''
            ).toLowerCase().trim();
            console.log("Auth: Handling user auth for", email);

            // 1. Security: Domain Lock
            const allowedDomains = ['splservices.com.au', 'linenhub.com.au', 'splaundry.com.au', 'southpacificlaundry.com.au', 'southpacificlaundry.onmicrosoft.com', 'procureflow.dev'];
            const userDomain = email.includes('@') ? email.split('@')[1] : '';
            if (!email || !userDomain || !allowedDomains.includes(userDomain)) {
                console.error("Auth: Unauthorized domain:", email);
                alert("Access Restricted: Only @splservices.com.au and @linenhub.com.au accounts are allowed.");
                await supabase.auth.signOut();
                logAction('AUTH_FAILED_DOMAIN_RESTRICTION', { email });
                return;
            }

            // 2. Azure AD Graph Sync (Auto-fetch Job/Dept) - DEPRECATED / REMOVED
            // We now rely on the 'sync-directory' Edge Function or DirectoryService if needed.
            // For now, we skip the direct Graph call to avoid 'provider_token' dependency.
            const adProfile = { jobTitle: '', department: '', officeLocation: '' };


            // 3. Fetch user from our DB
            // We prioritize email lookup to handle pre-invited users who have a placeholder UUID 
            // that doesn't yet match their Azure AD auth.uid().
            console.log("Auth: Querying database for user record...");
            let { data: rawData, error } = await supabase
                .from('users')
                .select('*, user_roles(role_id)')
                .ilike('email', email) // Use case-insensitive email lookup
                .maybeSingle(); // maybeSingle returns null if not found instead of raising PGRST116

            if (!rawData && !error) {
                // If not found by email, attempt lookup by ID (standard returning users)
                const idResult = await supabase
                    .from('users')
                    .select('*, user_roles(role_id)')
                    .eq('id', session.user.id)
                    .maybeSingle();
                rawData = idResult.data;
                error = idResult.error;
            }

            if (!isCurrent()) return;
            if (error) {
                console.error("Auth: Error fetching user from DB:", error);
                throw error;
            }

            let userData: User | null = rawData ? mapAuthUserRow(rawData as DbUserAuthRow) : null;

            // 4. JIT Migration: Link Auth ID if missing
            if (rawData && session.user.id && (!rawData.auth_user_id || rawData.auth_user_id !== session.user.id)) {
                 console.log("Auth: Linking user identity...");
                 const { error: linkErr } = await supabase.rpc('link_user_identity');
                 if (linkErr) console.error("Auth: Failed to link identity", linkErr);
                 else console.log("Auth: Identity linked successfully.");
            }

            if (!isCurrent()) return;

            // 5. Load Persistent Preferences
            if (userData?.preferences) {
                const { activeSiteIds: pSites } = userData.preferences;
                // Only restore DB site preferences when there is NO existing localStorage
                // selection. localStorage is the authoritative source for an active session
                // (it reflects the user's most recent explicit choice). The DB copy acts as
                // a cross-device / first-login fallback only — we must not let a token
                // refresh or background auth event silently overwrite the user's selection.
                const hasCurrentLocalSelection = (() => {
                    try {
                        const raw = localStorage.getItem('activeSiteIds');
                        if (!raw) return false;
                        const parsed = JSON.parse(raw) as unknown;
                        return Array.isArray(parsed) && (parsed as unknown[]).length > 0;
                    } catch { return false; }
                })();
                if (!hasCurrentLocalSelection && pSites && Array.isArray(pSites) && pSites.length > 0) {
                    _setActiveSiteIds(pSites);
                    localStorage.setItem('activeSiteIds', JSON.stringify(pSites));
                }
            }

            if (!userData) {
                // 4. New User - Registration or Merge Logic
                console.log("Auth: User not found by ID. Checking by email to merge invitations...");
                
                // Check if user exists by email (Invited by Admin)
                const { data: existingByEmail } = await supabase
                    .from('users')
                    .select('*, user_roles(role_id)')
                    .ilike('email', email) // Case insensitive check
                    .single();

                if (existingByEmail) {
                    console.log("Auth: Found pre-invited user. Merging Auth ID...", existingByEmail.id, "->", session.user.id);
                    // Update the placeholder ID to the real Auth ID
                    // This is critical for RLS and consistency
                    const { error: mergeError } = await supabase
                        .from('users')
                        .update({ 
                            id: session.user.id, // Migrate to Auth ID
                            status: 'APPROVED', // Auto-confirm invited users
                            avatar: session.user.user_metadata.avatar_url || existingByEmail.avatar || '',
                            last_sign_in_at: new Date().toISOString()
                        })
                        .eq('id', existingByEmail.id); // Target the old ID

                    if (mergeError) {
                        console.error("Auth: Merge failed", mergeError);
                        // If merge fails (e.g. FK constraints), we might be stuck. 
                        // But for new invites, it usually works.
                        alert("Account setup error: Could not link invitation. Please contact support.");
                        logAction('USER_MERGE_FAILED', { oldId: existingByEmail.id, newId: session.user.id, email, error: mergeError.message });
                        return;
                    }
                    
                    // Reload successfully merged user
                     const { data: mergedUser } = await supabase.from('users').select('*, user_roles(role_id)').eq('id', session.user.id).single();
                     if (mergedUser) {
                         userData = mapAuthUserRow(mergedUser as DbUserAuthRow);
                        logAction('USER_MERGED_INVITATION', { userId: userData.id, email: userData.email, oldId: existingByEmail.id });
                     }
                } else {
                    // Truly New User
                    console.log("Auth: User not in DB, checking for pre-provisioned email...");
                    
                    const { data: count, error: countError } = await supabase.rpc('get_user_count');
                    const finalCount = countError ? 1 : count; 
                    const isFirstUser = finalCount === 0;

                    // Check for pre-provisioned user (by email) with different ID
                    const { data: preUser } = await supabase.from('users').select('*, user_roles(role_id)').ilike('email', email).maybeSingle();
                    
                    let roleToUse = isFirstUser ? 'ADMIN' : 'SITE_USER';
                    let statusToUse = isFirstUser ? 'APPROVED' : 'PENDING_APPROVAL';
                    let sitesToUse: string[] = [];
                    let invitedAtToUse = null;
                    let invitationExpiresAtToUse = null;

                    if (preUser) {
                        console.log("Auth: Found pre-provisioned user, migrating to Auth ID...");
                        roleToUse = preUser.role_id;
                        statusToUse = preUser.status;
                        sitesToUse = preUser.site_ids || [];
                        invitedAtToUse = preUser.invited_at;
                        invitationExpiresAtToUse = preUser.invitation_expires_at;

                        // Delete the placeholder so we can insert the real Auth user
                        await supabase.from('users').delete().eq('id', preUser.id);
                        logAction('USER_PRE_PROVISIONED_MIGRATED', { oldId: preUser.id, newId: session.user.id, email });
                    }

                    const dbUser = {
                        id: session.user.id,
                        auth_user_id: session.user.id,
                        email: email,
                        name: session.user.user_metadata?.full_name || session.user.user_metadata?.name || email.split('@')[0] || 'Unknown User',
                        role_id: roleToUse,
                        status: statusToUse,
                        avatar: session.user.user_metadata.avatar_url || session.user.user_metadata.picture || '',
                        job_title: adProfile.jobTitle,
                        department: adProfile.department || adProfile.officeLocation,
                        created_at: new Date().toISOString(),
                        site_ids: sitesToUse,
                        invited_at: invitedAtToUse,
                        invitation_expires_at: invitationExpiresAtToUse
                    };

                    console.log("Auth: Inserting new user:", dbUser.email, "Is First:", isFirstUser);
                    const { error: insertError } = await supabase
                        .from('users')
                        .insert([dbUser]);

                    if (insertError) {
                        console.error("Auth: Registration failed", insertError);
                        logAction('USER_REGISTRATION_FAILED', { email: dbUser.email, error: insertError.message });
                        throw insertError;
                    }
                    
                    // Local object for immediate state
                    userData = {
                        id: dbUser.id,
                        name: dbUser.name,
                        email: dbUser.email,
                        role: dbUser.role_id as UserRole,
                        realRole: dbUser.role_id as UserRole,
                        roleIds: [dbUser.role_id as UserRole],
                        avatar: dbUser.avatar,
                        jobTitle: dbUser.job_title,
                        status: dbUser.status === 'APPROVED' ? 'APPROVED' : 'PENDING_APPROVAL',
                        createdAt: dbUser.created_at,
                        siteIds: [],
                        department: dbUser.department,
                        preferences: { theme, activeSiteIds }
                    };
                    logAction('USER_REGISTERED', { userId: userData.id, email: userData.email, role: userData.role, status: userData.status });
                }
            }
            else {
                 // Update existing user with latest AD info if valid and different?
                 // For now, only on creation or if we want to sync every login.
                 // Let's sync if fields are empty or mismatched to keep data fresh.
                 const newJob = adProfile.jobTitle;
                 const newDept = adProfile.department || adProfile.officeLocation;
                 
                 if ((newJob && newJob !== userData.jobTitle) || (newDept && newDept !== userData.department)) {
                     console.log("Auth: Syncing outdated profile with AD data...");
                     await supabase.from('users').update({
                         job_title: newJob || userData.jobTitle,
                         department: newDept || userData.department
                     }).eq('id', userData.id);
                     
                     userData.jobTitle = newJob || userData.jobTitle;
                     userData.department = newDept || userData.department;
                     logAction('USER_PROFILE_SYNCED', { userId: userData.id, email: userData.email, jobTitle: newJob, department: newDept });
                 }
            }

            if (isCurrent()) {
                authenticatedSubjectRef.current = session.user.id;
                console.log("Auth: Successfully authenticated user:", userData.email, "Status:", userData.status);
                
                // Account metadata is used only for display preferences. Legacy profiles
                // may have a different ID from the authenticated identity.
                const subject = session.user.id;
                const pendingTheme = pendingThemesRef.current.get(subject) ?? readBrowserTheme(pendingThemeKey(subject));
                const accountTheme = validTheme(session.user.user_metadata?.procureflowTheme);
                const restoredTheme = pendingTheme ?? accountTheme ?? validTheme(userData.preferences?.theme) ??
                    readBrowserTheme('app-theme') ?? 'dark';
                _setTheme(restoredTheme);
                if (pendingTheme && pendingTheme !== accountTheme) {
                    pendingThemesRef.current.set(subject, pendingTheme);
                    persistAccountTheme(subject, pendingTheme);
                } else if (pendingTheme) {
                    pendingThemesRef.current.delete(subject);
                    rememberBrowserTheme(pendingThemeKey(subject), null);
                }
                userData.preferences = { activeSiteIds, ...userData.preferences, theme: restoredTheme,
                    featureUpdatesHidden: session.user.user_metadata?.featureUpdatesHidden === true };
                setCurrentUser(applySessionRoleOverride(userData));
                setAuthSessionId(getFeatureUpdateSessionId(session.access_token, session.user.last_sign_in_at || session.user.id));
                setIsAuthenticated(true);
                setIsPendingApproval(userData.status !== 'APPROVED');
                persistSessionActivity(userData.id, true);
                
                // Initialize Active Site Context
                // IMPORTANT: Read from localStorage rather than the `activeSiteIds` React
                // state variable to avoid stale-closure capture. handleUserAuth is defined
                // inside a useEffect that runs once on mount; the closed-over `activeSiteIds`
                // value may be [] even when a valid selection already exists in localStorage,
                // causing a spurious reset to a single site on every token refresh.
                const currentSiteIds = (() => {
                    try {
                        const raw = localStorage.getItem('activeSiteIds');
                        if (!raw) return [] as string[];
                        const parsed = JSON.parse(raw) as unknown;
                        return Array.isArray(parsed) ? (parsed as string[]) : ([] as string[]);
                    } catch { return [] as string[]; }
                })();

                if (!isEffectiveAdminUser(userData)) {
                     if (userData.siteIds && userData.siteIds.length > 0) {
                         // Ensure currently selected sites are valid for this user
                         const validIds = currentSiteIds.filter(id => userData.siteIds.includes(id));
                         
                         if (validIds.length === 0) {
                             // Default to ALL assigned sites (not just the first) so
                             // multi-site users see their full data set on first load.
                             if(mounted) {
                                 _setActiveSiteIds(userData.siteIds);
                                 localStorage.setItem('activeSiteIds', JSON.stringify(userData.siteIds));
                             }
                         } else if (validIds.length !== currentSiteIds.length) {
                             // Trim to only the sites this user is permitted to see
                             if(mounted) {
                                 _setActiveSiteIds(validIds);
                                 localStorage.setItem('activeSiteIds', JSON.stringify(validIds));
                             }
                         }
                         // else: currentSiteIds are fully valid — leave them untouched
                     } else {
                         // No access to any sites
                         if(mounted) {
                             _setActiveSiteIds([]);
                             localStorage.setItem('activeSiteIds', JSON.stringify([]));
                         }
                     }
                }

                if (userData.status === 'APPROVED') {
                    // State changes (isAuthenticated, activeSiteIds) will automatically trigger reloadData 
                    // via the useEffect hook, preventing race conditions from overlapping fetches.
                    logAction('USER_LOGIN', { email: userData.email, userId: userData.id });
                } else {
                    logAction('USER_LOGIN_PENDING_APPROVAL', { email: userData.email, userId: userData.id });
                }
            }
        } catch (err) {
            console.error("Auth: handleUserAuth failed:", err);
            if (isCurrent()) {
                authenticatedSubjectRef.current = null;
                setIsAuthenticated(false);
                setCurrentUser(null);
                logAction('AUTH_FAILED', { email: session.user.email, error: (err as Error).message });
            }
        } finally {
            if (isCurrent()) setIsLoadingAuth(false);
        }
    };

    const unsubscribeAuth = initializeAuth();
    // The client's autoRefreshToken owns foreground/session refresh. The independent idle
    // timer below still enforces the existing application inactivity policy.
    return () => {
        mounted = false;
        clearTimeout(safetyTimeout);
        unsubscribeAuth?.();
    };
  }, []); // Eslint might warn about reloadData dependency, but we want this to run once on mount.

  // Apply Theme & Branding to DOM
  useEffect(() => {
    rememberBrowserTheme('app-theme', theme);
    const root = globalThis.document.documentElement;
    if (theme === 'dark') {
        root.classList.add('dark');
    } else {
        root.classList.remove('dark');
    }
  }, [theme]);

  useEffect(() => {
      const root = globalThis.document.documentElement;
      
      // Font Handling
      if (branding.fontFamily === 'serif') root.style.setProperty('--font-family', 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif');
      else if (branding.fontFamily === 'mono') root.style.setProperty('--font-family', 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace');
      else root.style.setProperty('--font-family', 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif');

      // Color Handling
      root.style.setProperty('--color-brand', branding.primaryColor);
      root.style.setProperty('--color-brand-rgb', hexToRgb(branding.primaryColor));
      
      // Optional: If we want to use secondary color in CSS vars later
      root.style.setProperty('--color-secondary', branding.secondaryColor);
      root.style.setProperty('--color-secondary-rgb', hexToRgb(branding.secondaryColor));

      localStorage.setItem('app-branding', JSON.stringify(branding));
      const effectiveAppName = (branding.appName && branding.appName.toLowerCase() !== 'mercerflow') ? branding.appName : 'ProcureFlow';
      document.title = effectiveAppName;

      // --- Dynamic Manifest & Favicon Injection ---
      // 1. Favicon
      const effectiveFavicon = (branding.logoUrl && !branding.logoUrl.includes('mercer') && !branding.logoUrl.includes('spl')) ? branding.logoUrl : '/favicon.svg';
      const linkFavicon = document.querySelector("link[rel='icon'][type='image/svg+xml']") as HTMLLinkElement
          || document.querySelector("link[rel*='icon']") as HTMLLinkElement
          || document.createElement('link');
      linkFavicon.type = effectiveFavicon.endsWith('.svg') ? 'image/svg+xml' : (effectiveFavicon.endsWith('.ico') ? 'image/x-icon' : 'image/png');
      linkFavicon.rel = 'icon';
      linkFavicon.href = effectiveFavicon;
      if (!linkFavicon.parentNode) {
          document.getElementsByTagName('head')[0].appendChild(linkFavicon);
      }

      // 2. Apple Touch Icon
      const linkApple = document.querySelector("link[rel='apple-touch-icon']") as HTMLLinkElement || document.createElement('link');
      linkApple.rel = 'apple-touch-icon';
      linkApple.href = '/icons/apple-touch-icon.png';
      document.getElementsByTagName('head')[0].appendChild(linkApple);

      // 3. Meta Theme Color
      const metaTheme = document.querySelector("meta[name='theme-color']") as HTMLMetaElement || document.createElement('meta');
      metaTheme.name = 'theme-color';
      metaTheme.content = branding.primaryColor;
      document.getElementsByTagName('head')[0].appendChild(metaTheme);

      // 4. Dynamic Manifest
      const manifest = {
          name: effectiveAppName,
          short_name: effectiveAppName.length > 12 ? effectiveAppName.substring(0, 12) : effectiveAppName,
          start_url: ".",
          display: "standalone",
          background_color: "#ffffff",
          theme_color: branding.primaryColor,
          orientation: "portrait",
          icons: [
              {
                  src: "/icons/icon-192x192.png",
                  sizes: "192x192",
                  type: "image/png",
                  purpose: "any"
              },
              {
                  src: "/icons/icon-512x512.png",
                  sizes: "512x512",
                  type: "image/png",
                  purpose: "any"
              },
              {
                  src: "/icons/icon-maskable-192x192.png",
                  sizes: "192x192",
                  type: "image/png",
                  purpose: "maskable"
              },
              {
                  src: "/icons/icon-maskable-512x512.png",
                  sizes: "512x512",
                  type: "image/png",
                  purpose: "maskable"
              }
          ]
      };
      
      const stringManifest = JSON.stringify(manifest);
      const blob = new Blob([stringManifest], {type: 'application/json'});
      const manifestURL = URL.createObjectURL(blob);
      
      const linkManifest = document.querySelector("link[rel='manifest']") as HTMLLinkElement || document.createElement('link');
      linkManifest.rel = 'manifest';
      linkManifest.href = manifestURL;
      document.getElementsByTagName('head')[0].appendChild(linkManifest);

  }, [branding]);

  // authConfig removed - managed via backend

  // Helper to get RGB string for opacity support
  function hexToRgb(hex: string) {
    const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    return result ? `${parseInt(result[1], 16)}, ${parseInt(result[2], 16)}, ${parseInt(result[3], 16)}` : '37, 99, 235';
  }

  const updateBranding = async (newBranding: AppBranding) => {
      const normalizedBranding = normalizeBranding(newBranding);
      setBranding(normalizedBranding);
      try {
          await db.updateBranding(normalizedBranding);
          logAction('BRANDING_UPDATED', { primaryColor: normalizedBranding.primaryColor, appName: normalizedBranding.appName });
      } catch (e) {
          console.error("Failed to persist branding", e);
      }
  };

  // --- Auth Operations ---
  const login = async () => {
      if (import.meta.env.DEV && (qaMode || !isSupabaseConfigured)) {
          localStorage.setItem('pf_qa_mode', '1');
          await startDevelopmentSession();
          return;
      }

      if (!isSupabaseConfigured) {
          alert('Authentication is not configured. Please contact your system administrator.');
          logAction('LOGIN_CONFIGURATION_MISSING', {});
          return;
      }

      const { error } = await supabase.auth.signInWithOAuth({
          provider: 'azure',
          options: {
              scopes: 'openid profile email User.Read User.ReadBasic.All Mail.Send offline_access',
              queryParams: {
                  prompt: 'select_account'
              },
              redirectTo: globalThis.location.origin
          }
      });
      if (error) {
          console.error("Login failed:", error.message);
          alert(`Login failed: ${error.message}`);
          logAction('LOGIN_INITIATE_FAILED', { error: error.message });
      } else {
          logAction('LOGIN_INITIATED', { provider: 'azure' });
      }
  };

  const sendWelcomeEmail = async (toEmail: string, name: string, siteIdOverride?: string): Promise<boolean> => {
       try {
          const svc = new DirectoryService(supabase);
          

          const siteId = siteIdOverride || activeSiteIds[0] || currentUser?.siteIds?.[0] || '';
          const invitedByName = currentUser?.name || 'Admin';
          
          const emailSent = await svc.sendMail({
              to: toEmail,
              from: branding.emailTemplate?.fromEmail || currentUser?.email || '',
              subject: branding.emailTemplate?.subject ? 
                  branding.emailTemplate.subject.replace(/{name}/g, name).replace(/{app_name}/g, branding.appName).replace(/{invited_by_name}/g, invitedByName) 
                  : `Welcome to ${branding.appName}`,
              html: branding.emailTemplate?.body ? 
                  branding.emailTemplate.body.replace(/{name}/g, name).replace(/{app_name}/g, branding.appName).replace(/{invited_by_name}/g, invitedByName) 
                  : `
                    <p>Hi ${name},</p>
                    <p>You have been invited to join <strong>${branding.appName}</strong> by ${invitedByName}.</p>
                    <p>Please click the link below to get started:</p>
                    <p>{link}</p>
                    <p>Best regards,<br/>The Admin Team</p>
                  `,
              siteId,
              invitedByName
          });
          if (emailSent) {
              logAction('WELCOME_EMAIL_SENT', { toEmail, name, siteId });
          } else {
              logAction('WELCOME_EMAIL_FAILED', { toEmail, name, siteId, reason: 'Service returned false' });
          }
          return emailSent;
      } catch (e: unknown) {
          console.error("Failed to send welcome email", e);
          // siteId might not be defined if error happened before it was set, but we can try to recalculate or define it outside
          // To be safe, let's use a safe fallback or define it outside try block.
          // Ideally we lift definition out. 
           logAction('WELCOME_EMAIL_FAILED', { toEmail, name, error: (e as Error).message });
          return false;
      }
  };

  const logout = async (reason: 'manual' | 'idle' = 'manual') => {
      if (logoutInProgressRef.current) return;

      logoutInProgressRef.current = true;
      logoutReasonRef.current = reason;
      setIdleSecondsRemaining(null);

      if (reason === 'idle') {
          writeSessionLogoutNotice({ reason, createdAt: Date.now() });
      }

      clearRoleOverride();
      resetSessionLinenFact();
      clearFeatureUpdatePresentation(sessionStorage);
      setAuthSessionId(null);

      // Immediately clear local state so the UI instantly resets to the login screen
      setCurrentUser(null);
      setIsAuthenticated(false);
      setIsPendingApproval(false);

      if (qaMode) {
          logoutInProgressRef.current = false;
          return;
      }

      try {
          await supabase.auth.signOut();
      } catch (error) {
          console.error("Logout failed:", error);
      } finally {
          logoutInProgressRef.current = false;
          logoutReasonRef.current = null;
      }
  };

  const handleStaySignedIn = async () => {
      markSessionActivity(true);

      if (qaMode) return;

      try {
          await supabase.auth.getSession();
      } catch (error) {
          console.error('Session: Failed to refresh active session.', error);
      }
  };

  useEffect(() => {
      if (qaMode || !isAuthenticated || !currentUser?.id) {
          setIdleSecondsRemaining(null);
          return;
      }

      const sessionActivityKey = getSessionActivityStorageKey(currentUser.id);

      const syncActivityTimestamp = () => {
          const raw = localStorage.getItem(sessionActivityKey);
          const storedAt = raw ? Number(raw) : NaN;
          const nextActivityAt = Number.isFinite(storedAt) && storedAt > 0 ? storedAt : Date.now();

          lastSessionActivityRef.current = nextActivityAt;

          if (!Number.isFinite(storedAt) || storedAt <= 0) {
              persistSessionActivity(currentUser.id, true);
          }
      };

      const evaluateIdleState = () => {
          const remainingMs = SESSION_IDLE_TIMEOUT_MS - (Date.now() - lastSessionActivityRef.current);

          if (remainingMs <= 0) {
              setIdleSecondsRemaining(0);
              if (!logoutInProgressRef.current) {
                  void logout('idle');
              }
              return;
          }

          if (remainingMs <= SESSION_WARNING_WINDOW_MS) {
              setIdleSecondsRemaining(Math.max(1, Math.ceil(remainingMs / 1000)));
              return;
          }

          setIdleSecondsRemaining(null);
      };

      const handleUserActivity = () => {
          markSessionActivity();
      };

      const handleStorageSync = (event: StorageEvent) => {
          if (event.key !== sessionActivityKey || !event.newValue) return;

          const nextTimestamp = Number(event.newValue);
          if (!Number.isFinite(nextTimestamp) || nextTimestamp <= 0) return;

          lastSessionActivityRef.current = nextTimestamp;
          setIdleSecondsRemaining(null);
      };

      syncActivityTimestamp();
      evaluateIdleState();

      globalThis.addEventListener('pointerdown', handleUserActivity, { passive: true });
      globalThis.addEventListener('keydown', handleUserActivity);
      globalThis.addEventListener('wheel', handleUserActivity, { passive: true });
      globalThis.addEventListener('touchstart', handleUserActivity, { passive: true });
      globalThis.addEventListener('storage', handleStorageSync);
      globalThis.addEventListener('focus', evaluateIdleState);
      document.addEventListener('visibilitychange', evaluateIdleState);

      const idleInterval = globalThis.setInterval(evaluateIdleState, 1000);

      return () => {
          globalThis.clearInterval(idleInterval);
          globalThis.removeEventListener('pointerdown', handleUserActivity);
          globalThis.removeEventListener('keydown', handleUserActivity);
          globalThis.removeEventListener('wheel', handleUserActivity);
          globalThis.removeEventListener('touchstart', handleUserActivity);
          globalThis.removeEventListener('storage', handleStorageSync);
          globalThis.removeEventListener('focus', evaluateIdleState);
          document.removeEventListener('visibilitychange', evaluateIdleState);
      };
  }, [currentUser?.id, isAuthenticated, logout, markSessionActivity, persistSessionActivity, qaMode]);

  // --- Security Operations ---
  
  const hasPermission = (permissionId: PermissionId): boolean => {
      if (!currentUser) return false;
      // Admins have all permissions implicitly (safe fallback)
      if (isEffectiveAdminUser(currentUser)) return true;
      
      const assignedRoleIds = sessionRoleOverrideRef.current
          ? [currentUser.role]
          : getAssignedRoleIds(currentUser);
      return roles.some(role => assignedRoleIds.includes(role.id) && role.permissions.includes(permissionId));
  };

  const isUserAdmin = (): boolean => isEffectiveAdminUser(currentUser);

  const canApproveAmount = useCallback((amount: number): boolean => {
      if (!currentUser) return false;
      if (isEffectiveAdminUser(currentUser)) return true;
      if (!hasPermission('approve_requests')) return false;
      const assignedRoleIds = sessionRoleOverrideRef.current
          ? [currentUser.role]
          : getAssignedRoleIds(currentUser);
      const approvingRoles = roles.filter(r => assignedRoleIds.includes(r.id) && r.permissions.includes('approve_requests'));
      if (approvingRoles.length === 0) return false;
      const hasUnlimited = approvingRoles.some(r => !r.maxApprovalLimit || r.maxApprovalLimit <= 0);
      if (hasUnlimited) return true;
      const maxLimit = Math.max(...approvingRoles.map(r => r.maxApprovalLimit || 0));
      return maxLimit <= 0 || amount <= maxLimit;
  }, [currentUser, roles]);

  const canCreateOrderAmount = useCallback((amount: number): boolean => {
      if (!currentUser) return false;
      if (isEffectiveAdminUser(currentUser)) return true;
      if (!hasPermission('create_request')) return false;
      const assignedRoleIds = sessionRoleOverrideRef.current
          ? [currentUser.role]
          : getAssignedRoleIds(currentUser);
      const orderingRoles = roles.filter(r => assignedRoleIds.includes(r.id) && r.permissions.includes('create_request'));
      if (orderingRoles.length === 0) return false;
      const hasUnlimited = orderingRoles.some(r => !r.maxOrderLimit || r.maxOrderLimit <= 0);
      if (hasUnlimited) return true;
      const maxLimit = Math.max(...orderingRoles.map(r => r.maxOrderLimit || 0));
      return maxLimit <= 0 || amount <= maxLimit;
  }, [currentUser, roles]);

  const canReceiveOrder = useCallback((po: PORequest): boolean => {
      if (!currentUser || !po) return false;
      if (isEffectiveAdminUser(currentUser)) return true;

      const assignedRoleIds = sessionRoleOverrideRef.current
          ? [currentUser.role]
          : getAssignedRoleIds(currentUser);
      const assignedRoles = roles.filter(r => assignedRoleIds.includes(r.id));

      // Roles with siteScopeMode === 'ALL' see and can receive across all sites
      const hasAllSiteScope = assignedRoles.some(r => r.siteScopeMode === 'ALL');
      if (hasAllSiteScope) return true;

      // User must have access to the site where the request was made
      if (po.siteId) {
          const userSiteIds = currentUser.siteIds || [];
          if (!userSiteIds.includes(po.siteId)) {
              return false;
          }
      }

      // Anyone with access to the site where the request was made can record deliveries,
      // not just the ones they personally raised, and without self-receipting restrictions.
      return true;
  }, [currentUser, roles]);

  const [siteWorkflows, setSiteWorkflows] = useState<SiteApprovalWorkflow[]>([]);

  const canApproveOrder = useCallback((po: PORequest): boolean => {
      if (!currentUser || !po) return false;

      const assignedRoleIds = sessionRoleOverrideRef.current
          ? [currentUser.role]
          : getAssignedRoleIds(currentUser);
      const assignedRoles = roles.filter(r => assignedRoleIds.includes(r.id));

      if (po.approvalEscalationStage) {
          const awaitingStageDecision = po.approvalEscalationStage === 'INTERMEDIATE'
              ? po.status === 'PENDING_APPROVAL'
              : po.status === 'ESCALATED';
          return awaitingStageDecision
              && currentUser.status === 'APPROVED'
              && currentUser.id === po.routingAssignedApproverId
              && currentUser.id !== po.requesterId
              && currentUser.siteIds.includes(po.siteId)
              && assignedRoles.some(role => role.id === 'ADMIN' || (
                  role.permissions.includes('approve_requests')
                  && (!role.maxApprovalLimit || role.maxApprovalLimit <= 0 || (po.totalAmount || 0) <= role.maxApprovalLimit)
              ));
      }

      // Check Segregation of Duties (SoD)
      if (!hasPermission('override_sod')) {
          const sodEnforced = assignedRoles.some(r => r.enforceSod !== false);
          if (sodEnforced && po.requesterId === currentUser.id) {
              return false;
          }
      }

      // Strict site-approval workflow check (only assigned Site Manager for PENDING_APPROVAL, only COO for ESCALATED; ADMINs cannot approve unless assigned)
      const wf = siteWorkflows.find(w => w.site_id === po.siteId && w.is_active);
      const userEmailLower = (currentUser.email || '').toLowerCase();

      if (po.status === 'ESCALATED') {
          if (!wf) return false;
          return Boolean(
              wf.escalation_manager_id === currentUser.id ||
              (userEmailLower && (wf.escalation_manager_email || '').toLowerCase() === userEmailLower)
          );
      }

      if (po.status === 'PENDING_APPROVAL' && wf) {
          return Boolean(
              wf.approval_manager_id === currentUser.id ||
              (userEmailLower && (wf.approval_manager_email || '').toLowerCase() === userEmailLower) ||
              (po.assignedApproverId && po.assignedApproverId === currentUser.id)
          );
      }

      if (!hasPermission('approve_requests')) return false;

      // Check financial authority limit
      const approvingRoles = assignedRoles.filter(r => r.permissions.includes('approve_requests'));
      const hasUnlimited = approvingRoles.some(r => !r.maxApprovalLimit || r.maxApprovalLimit <= 0);
      if (!hasUnlimited) {
          const maxLimit = Math.max(...approvingRoles.map(r => r.maxApprovalLimit || 0));
          if (maxLimit > 0 && (po.totalAmount || 0) > maxLimit) {
              return false;
          }
      }

      // Check site scoping
      const hasAllSiteScope = assignedRoles.some(r => r.siteScopeMode === 'ALL');
      if (!hasAllSiteScope && po.siteId && currentUser.siteIds && currentUser.siteIds.length > 0) {
          if (!currentUser.siteIds.includes(po.siteId)) {
              return false;
          }
      }

      // Check per-site assigned approval workflow authority
      if (!siteApprovalIntegrationService.canApproveOrderWithSiteWorkflowSync(po, currentUser, roles)) {
          return false;
      }

      return true;
  }, [currentUser, roles, siteWorkflows]);

  const getUserAuthorityLimits = useCallback(() => {
      if (!currentUser) {
          return { maxApprovalLimit: 0, maxOrderLimit: 0, siteScopeMode: 'ASSIGNED' as const, enforceSod: true };
      }
      if (isEffectiveAdminUser(currentUser)) {
          return { maxApprovalLimit: Infinity, maxOrderLimit: Infinity, siteScopeMode: 'ALL' as const, enforceSod: false };
      }
      const assignedRoleIds = sessionRoleOverrideRef.current
          ? [currentUser.role]
          : getAssignedRoleIds(currentUser);
      const assignedRoles = roles.filter(r => assignedRoleIds.includes(r.id));

      const approvingRoles = assignedRoles.filter(r => r.permissions.includes('approve_requests'));
      const maxApprovalLimit = approvingRoles.some(r => !r.maxApprovalLimit || r.maxApprovalLimit <= 0)
          ? Infinity
          : (approvingRoles.length > 0 ? Math.max(...approvingRoles.map(r => r.maxApprovalLimit || 0)) : 0);

      const orderingRoles = assignedRoles.filter(r => r.permissions.includes('create_request'));
      const maxOrderLimit = orderingRoles.some(r => !r.maxOrderLimit || r.maxOrderLimit <= 0)
          ? Infinity
          : (orderingRoles.length > 0 ? Math.max(...orderingRoles.map(r => r.maxOrderLimit || 0)) : 0);

      const hasAllSiteScope = assignedRoles.some(r => r.siteScopeMode === 'ALL');
      const siteScopeMode = hasAllSiteScope ? ('ALL' as const) : ('ASSIGNED' as const);
      const hasOverrideSod = hasPermission('override_sod');
      const enforceSod = !hasOverrideSod && assignedRoles.some(r => r.enforceSod !== false);

      return { maxApprovalLimit, maxOrderLimit, siteScopeMode, enforceSod };
  }, [currentUser, roles]);


  const createRole = async (role: RoleDefinition) => {
    setRoles(prev => [...prev, role]);
    try {
        await db.upsertRole(role);
        logAction('ROLE_CREATED', { roleId: role.id, roleName: role.name });
    } catch (e) {
        console.error("Failed to create role", e);
        reloadData();
        logAction('ROLE_CREATE_FAILED', { roleId: role.id, error: (e as Error).message });
    }
  };

  const updateRole = async (role: RoleDefinition) => {
    setRoles(prev => prev.map(r => r.id === role.id ? role : r));
    try {
        await db.upsertRole(role);
        logAction('ROLE_UPDATED', { roleId: role.id, roleName: role.name });
    } catch (e) {
        console.error("Failed to update role", e);
        reloadData();
        logAction('ROLE_UPDATE_FAILED', { roleId: role.id, error: (e as Error).message });
    }
  };

  const deleteRole = async (roleId: string) => {
      const role = roles.find(r => r.id === roleId);
      if(role?.isSystem) return; // Prevent deleting system roles
      setRoles(prev => prev.filter(r => r.id !== roleId));
      try {
          await db.deleteRole(roleId);
          logAction('ROLE_DELETED', { roleId });
      } catch (e) {
          console.error("Failed to delete role", e);
          reloadData();
          logAction('ROLE_DELETE_FAILED', { roleId, error: (e as Error).message });
      }
  };
  
  const updateTeamsWebhook = async (url: string) => {
      setTeamsWebhookUrl(url);
      try {
          await db.updateTeamsConfig(url);
          logAction('TEAMS_WEBHOOK_UPDATED', { url: url ? 'configured' : 'removed' });
      } catch (e) {
          console.error("Failed to update teams config", e);
          reloadData();
          logAction('TEAMS_WEBHOOK_UPDATE_FAILED', { error: (e as Error).message });
      }
  };

  const updateInboundEmailAddress = async (email: string) => {
      setInboundEmailAddress(email);
      try {
          await db.updateInboundEmailConfig(email);
          logAction('INBOUND_EMAIL_CONFIG_UPDATED', { email });
      } catch (e) {
          console.error("Failed to update inbound email config", e);
          reloadData();
          logAction('INBOUND_EMAIL_CONFIG_UPDATE_FAILED', { error: (e as Error).message });
      }
  };

  const saveFeatureUpdatesPreference = async (hidden: boolean): Promise<boolean> => {
      const userId = currentUser?.id;
      if (!userId) return false;
      try {
          let savedPreferences: UserPreferences;
          // Existing development-only auth fixture: never write a mock user's profile to production.
          const mock = import.meta.env.DEV && localStorage.getItem('pf_test_user');
          if (mock || qaMode) {
              savedPreferences = { theme, activeSiteIds, ...currentUser.preferences, featureUpdatesHidden: hidden };
              if (mock) localStorage.setItem('pf_test_user', JSON.stringify({ ...JSON.parse(mock), preferences: savedPreferences }));
          } else {
              // updateUser merges this one display preference into the authenticated
              // user's metadata, without replacing their profile, theme or site settings.
              const { data, error } = await supabase.auth.updateUser({ data: { featureUpdatesHidden: hidden } });
              if (error) throw error;
              if (data.user?.user_metadata?.featureUpdatesHidden !== hidden) return false;
              savedPreferences = { theme, activeSiteIds, ...currentUser.preferences, featureUpdatesHidden: hidden };
          }
          setCurrentUser(previous => previous?.id === userId ? { ...previous, preferences: savedPreferences } : previous);
          return true;
      } catch (error) {
          console.error('Unable to save feature update preference', error);
          return false;
      }
  };

  const updateProfile = async (updates: Partial<User> & { pwaInstallPromptHidden?: boolean }) => {
      if (!currentUser) return;
      try {
          const payload: Record<string, any> = {
              name: updates.name,
              avatar: updates.avatar,
              job_title: updates.jobTitle,
              department: updates.department,
              approval_reason: updates.approvalReason
          };
          const mergedPrefs: UserPreferences | undefined = updates.pwaInstallPromptHidden !== undefined || updates.preferences
              ? {
                  theme,
                  activeSiteIds,
                  ...(currentUser.preferences || {}),
                  ...(updates.preferences || {}),
                  ...(updates.pwaInstallPromptHidden !== undefined ? { pwaInstallPromptHidden: updates.pwaInstallPromptHidden } : {})
              }
              : undefined;
          if (mergedPrefs) payload.preferences = mergedPrefs;

          const { error } = await supabase
              .from('users')
              .update(payload)
              .eq('id', currentUser.id);

          if (error) throw error;

          const nextUpdates = mergedPrefs ? { ...updates, preferences: mergedPrefs } : updates;
          setCurrentUser(prev => prev ? ({ ...prev, ...nextUpdates }) : null);
          setUsers(prev => prev.map(u => u.id === currentUser.id ? { ...u, ...nextUpdates } : u));
          logAction('USER_PROFILE_UPDATED', { userId: currentUser.id, email: currentUser.email, updates: Object.keys(updates) });
      } catch (e) {
          console.error("Failed to update profile:", e);
          logAction('USER_PROFILE_UPDATE_FAILED', { userId: currentUser.id, email: currentUser.email, error: (e as Error).message });
          throw e;
      }
  };

  const switchRole = (roleId: UserRole) => {
      if (!currentUser) return;
      const realRole = currentUser.realRole || currentUser.role;
      const targetRole = roles.find(role => role.id === roleId);
      if (!userHasAssignedRole(currentUser, 'ADMIN') || !targetRole) {
          console.warn('Role switch denied: only real admins can switch to an existing role.');
          return;
      }

      setRoleOverride(roleId === realRole ? null : roleId);
      setCurrentUser(prev => prev ? ({ ...prev, realRole, role: roleId }) : null);
      logAction('USER_ROLE_SWITCHED', { userId: currentUser.id, email: currentUser.email, newRole: roleId, oldRole: currentUser.role });
  };

  const updateUserRole = (userId: string, role: UserRole) => {
      setUsers(prev => prev.map(u => u.id === userId ? { ...u, role, roleIds: getAssignedRoleIds({ ...u, role }) } : u));
      if (currentUser?.id === userId) {
          const nextRoleIds = getAssignedRoleIds({ ...currentUser, role, realRole: role });
          if (!nextRoleIds.includes('ADMIN')) clearRoleOverride();
          setCurrentUser(prev => prev ? ({ ...prev, realRole: role, role, roleIds: nextRoleIds }) : null);
      }
      // Persistence handled by updateUserAccess for full updates
      const user = users.find(u => u.id === userId);
      if (user && user.role !== role) {
          logAction('USER_ROLE_UPDATED', { userId, email: user.email, oldRole: user.role, newRole: role });
      }
  };

  const updateUserAccess = async (userId: string, role: UserRole, roleIds: UserRole[], siteIds: string[]) => {
      const user = users.find(u => u.id === userId);
      if(!user) return;

      const nextRoleIds = getAssignedRoleIds({ role, realRole: role, roleIds });
      
      // Auto-approve user if their access is actively updated while they were pending approval (SSO flow)
      const nextStatus = user.status === 'PENDING_APPROVAL' ? 'APPROVED' : user.status;
      const updatedUser = { ...user, role, realRole: role, roleIds: nextRoleIds, siteIds, status: nextStatus };
      setUsers(prev => prev.map(u => u.id === userId ? updatedUser : u));
      
      if (currentUser?.id === userId) {
          if (!nextRoleIds.includes('ADMIN')) clearRoleOverride();
          setCurrentUser(prev => prev ? ({ ...prev, realRole: role, role, roleIds: nextRoleIds, siteIds }) : null);
      }

      try {
          await db.upsertUser(updatedUser);
          logAction('USER_ACCESS_UPDATED', { userId, email: user.email, role, roleIds: nextRoleIds, siteIds });
      } catch (e) {
          console.error("Failed to update user access", e);
          reloadData();
          logAction('USER_ACCESS_UPDATE_FAILED', { userId, email: user.email, error: (e as Error).message });
      }
  };

  const addUser = async (user: User, shouldSendInvite: boolean = false) => {
      const expiry = new Date();
      expiry.setDate(expiry.getDate() + 7); // Aligned to 7 days
      const normalizedEmail = user.email?.toLowerCase();
      const normalizedRoleIds = getAssignedRoleIds(user);
      let userWithExpiry = { ...user, email: normalizedEmail, roleIds: normalizedRoleIds, invitationExpiresAt: expiry.toISOString() };
      
      if (shouldSendInvite && normalizedEmail) {
          try {
              // Pass the user's primary siteId if available
              const emailSent = await sendWelcomeEmail(normalizedEmail, user.name || 'User', user.siteIds?.[0]);
              if (emailSent) {
                  userWithExpiry = { ...userWithExpiry, invitedAt: new Date().toISOString() };
              }
          } catch (e) {
              console.error("Failed to make invite email request", e);
          }
      }

      // Check if user with this email already exists (handles re-inviting deleted users)
      const existingUser = users.find(u => u.email?.toLowerCase() === user.email?.toLowerCase());
      
      if (existingUser) {
          // Update existing user instead of creating new
          const updatedUser = { ...existingUser, ...userWithExpiry, id: existingUser.id };
          setUsers(prev => prev.map(u => u.id === existingUser.id ? updatedUser : u));
          try {
              await db.createOrUpdateUserByEmail(updatedUser);
              logAction('USER_UPDATED_VIA_ADD', { userId: updatedUser.id, email: updatedUser.email, role: updatedUser.role, status: updatedUser.status });
          } catch (e) {
              console.error("Failed to update existing user", e);
              reloadData();
              logAction('USER_UPDATE_VIA_ADD_FAILED', { userId: updatedUser.id, email: updatedUser.email, error: (e as Error).message });
              throw e;
          }
      } else {
          // New user - add to list
          setUsers(prev => [...prev, userWithExpiry]);
          try {
              await db.createOrUpdateUserByEmail(userWithExpiry);
              logAction('USER_CREATED', { userId: userWithExpiry.id, email: userWithExpiry.email, role: userWithExpiry.role, siteIds: userWithExpiry.siteIds });
          } catch (e: unknown) {
              console.error("Failed to add user", e);
              reloadData();
              logAction('USER_CREATE_FAILED', { email: userWithExpiry.email, error: (e as Error).message });
              throw e;
          }
      }
  };

  const resendWelcomeEmail = async (email: string, name: string, siteId?: string): Promise<boolean> => {
    try {
      setIsLoadingData(true);
      
      const success = await sendWelcomeEmail(email, name, siteId);
      
      if (success) {
          // Since SSO is configured, once the welcome email is sent, the user is immediately considered approved and active.
          const user = users.find(u => u.email?.toLowerCase() === email.toLowerCase());
          if (user) {
              await db.updateUserStatus(user.id, 'APPROVED');
          }
          // Reload all data to refresh invitation status and expiry
          await reloadData();
          logAction('WELCOME_EMAIL_RESENT', { toEmail: email, name, siteId });
      }
      return success;
    } catch (e) {
      console.error("Resend failed", e);
      logAction('WELCOME_EMAIL_RESEND_FAILED', { toEmail: email, name, siteId, error: (e as Error).message });
      return false;
    } finally {
      setIsLoadingData(false);
    }
  };

  const archiveUser = async (userId: string) => {
      // Optimistic update
      setUsers(prev => prev.map(u => u.id === userId ? { ...u, status: 'ARCHIVED' } : u));
      try {
          await db.updateUserStatus(userId, 'ARCHIVED');
          logAction('USER_ARCHIVED', { userId });
      } catch (e) {
          console.error("Failed to archive user", e);
          reloadData();
          logAction('USER_ARCHIVE_FAILED', { userId, error: (e as Error).message });
      }
  };

  const reinstateUser = async (userId: string) => {
      // Optimistic update — move back to Pending so admin can manage them
      setUsers(prev => prev.map(u => u.id === userId ? { ...u, status: 'PENDING_APPROVAL' } : u));
      try {
          await db.updateUserStatus(userId, 'PENDING_APPROVAL');
          logAction('USER_REINSTATED', { userId });
      } catch (e) {
          console.error("Failed to reinstate user", e);
          reloadData();
          logAction('USER_REINSTATE_FAILED', { userId, error: (e as Error).message });
      }
  };

  // --- CRUD Operations ---

  // --- Workflow Operations ---
  const updateWorkflowStep = async (step: WorkflowStep) => {
      // Optimistic update
      setWorkflowSteps(prev => prev.map(s => s.id === step.id ? step : s));
      try {
          await db.upsertWorkflowStep(step);
          logAction('WORKFLOW_STEP_UPDATED', { stepId: step.id, name: step.stepName });
      } catch (e) {
          console.error("Failed to update workflow step", e);
          reloadData(); // Revert
          logAction('WORKFLOW_STEP_UPDATE_FAILED', { stepId: step.id, error: (e as Error).message });
      }
  };

  const addWorkflowStep = async (step: WorkflowStep) => {
      setWorkflowSteps(prev => [...prev, step]);
      try {
          await db.upsertWorkflowStep(step);
          logAction('WORKFLOW_STEP_ADDED', { stepId: step.id, name: step.stepName });
      } catch (e) {
          console.error("Failed to add workflow step", e);
          reloadData();
          logAction('WORKFLOW_STEP_ADD_FAILED', { stepId: step.id, error: (e as Error).message });
      }
  };

  const deleteWorkflowStep = async (id: string) => {
      setWorkflowSteps(prev => prev.filter(s => s.id !== id));
      try {
          await db.deleteWorkflowStep(id);
          logAction('WORKFLOW_STEP_DELETED', { stepId: id });
      } catch (e) {
         console.error("Failed to delete workflow step", e);
         reloadData();
         logAction('WORKFLOW_STEP_DELETE_FAILED', { stepId: id, error: (e as Error).message });
      }
  };

  // --- Notification Operations ---
  // --- Notification Operations ---
  const upsertNotificationRule = async (rule: NotificationRule) => {
      setNotificationRules(prev => {
          const exists = prev.find(n => n.id === rule.id);
          return exists ? prev.map(n => n.id === rule.id ? rule : n) : [...prev, rule];
      });
      try {
          await db.upsertNotificationRule(rule);
          logAction('NOTIFICATION_RULE_UPSERTED', { ruleId: rule.id, eventType: rule.eventType, isActive: rule.isActive });
      } catch (e) {
          console.error("Failed to upsert notification rule", e);
          reloadData();
          logAction('NOTIFICATION_RULE_UPSERT_FAILED', { ruleId: rule.id, error: (e as Error).message });
      }
  };

  const deleteNotificationRule = async (id: string) => {
      setNotificationRules(prev => prev.filter(n => n.id !== id));
      try {
          await db.deleteNotificationRule(id);
          logAction('NOTIFICATION_RULE_DELETED', { ruleId: id });
      } catch (e) {
           console.error("Failed to delete notification rule", e);
           reloadData();
           logAction('NOTIFICATION_RULE_DELETE_FAILED', { ruleId: id, error: (e as Error).message });
      }
  };
  
    const sendNotification = async (event: NotificationEventType, data: unknown) => {
        // 1. Get Matching Rules
        const rules = notificationRules.filter(r => r.eventType === event && r.isActive);
        if (rules.length === 0) return;

        console.log(`Processing ${rules.length} rules for ${event}`);

        // 2. Targets Map
        const targets = new Map<string, { 
            userId?: string, 
            emailAddress?: string, 
            email: boolean, 
            inApp: boolean, 
            teams: boolean 
        }>();

        const mergeTarget = (key: string, userData: Record<string, unknown>, channels: { email: boolean; inApp: boolean; teams: boolean }) => {
            const existing = targets.get(key) || { userId: userData.userId as string | undefined, emailAddress: userData.emailAddress as string | undefined, email: false, inApp: false, teams: false };
            targets.set(key, {
                userId: existing.userId,
                emailAddress: existing.emailAddress,
                email: existing.email || channels.email,
                inApp: existing.inApp || channels.inApp,
                teams: existing.teams || channels.teams
            });
        };

        for (const rule of rules) {
            for (const recipient of rule.recipients) {
                if (recipient.type === 'USER') {
                     mergeTarget(recipient.id, { userId: recipient.id }, recipient.channels);
                } else if (recipient.type === 'ROLE') {
                     const roleUsers = users.filter(u => u.role === recipient.id || u.realRole === recipient.id);
                     roleUsers.forEach(u => mergeTarget(u.id, { userId: u.id, emailAddress: u.email }, recipient.channels));
                } else if (recipient.type === 'REQUESTER') {
                     if ((data as { requesterId?: string }).requesterId) {
                        const reqUser = users.find(u => u.id === (data as { requesterId: string }).requesterId);
                        if (reqUser) mergeTarget(reqUser.id, { userId: reqUser.id, emailAddress: reqUser.email }, recipient.channels);
                     }
                } else if (recipient.type === 'EMAIL') {
                     if (recipient.id.includes('@')) {
                         mergeTarget(`email:${recipient.id}`, { emailAddress: recipient.id }, recipient.channels);
                     }
                }
            }
        }

        // 3. Dispatch
        // Teams (Global Check)
        const sendTeams = Array.from(targets.values()).some(t => t.teams);
        if (sendTeams && teamsWebhookUrl) {
             const message = `**ProcureFlow Notification**\n\nEvent: ${event}\nData: ${JSON.stringify(data, null, 2)}`;
             try {
                await fetch(teamsWebhookUrl, { method: 'POST', body: JSON.stringify({ text: message }) });
                logAction('NOTIFICATION_SENT_TEAMS', { event, data });
             } catch (e) {
                 console.error("Failed to send Teams webhook", e);
                 logAction('NOTIFICATION_TEAMS_FAILED', { event, data, error: (e as Error).message });
             }
        }

        // Individual Targets
        for (const [, target] of targets.entries()) {
            if (target.inApp && target.userId) {
                try {
                    await db.addNotification({
                        userId: target.userId,
                        title: event,
                        message: JSON.stringify(data),
                        link: ''
                    });
                    logAction('NOTIFICATION_SENT_INAPP', { event, userId: target.userId, data });
                } catch (e) { 
                    console.error("Failed to add in-app notification", e); 
                    logAction('NOTIFICATION_INAPP_FAILED', { event, userId: target.userId, error: (e as Error).message });
                }
            }
            
            if (target.email && target.emailAddress) {
                 // Updated to use DirectoryService for notifications
                 try {
                     const svc = new DirectoryService(supabase);
                     const siteId = activeSiteIds[0] || currentUser?.siteIds?.[0] || '';
                     
                     await svc.sendMail({
                         to: target.emailAddress,
                         from: currentUser?.email || '',
                         subject: `ProcureFlow Notification: ${event}`,
                         html: `<p>Event: ${event}</p><p>Details:</p><pre>${JSON.stringify(data, null, 2)}</pre>`,
                         siteId,
                         invitedByName: 'System Notification'
                     });
                     logAction('NOTIFICATION_SENT_EMAIL', { event, toEmail: target.emailAddress, data });
                 } catch (e) {
                     console.error("Failed to send notification email", e);
                     logAction('NOTIFICATION_EMAIL_FAILED', { event, toEmail: target.emailAddress, error: (e as Error).message });
                 }
                 // Removed USE_GRAPH_DELEGATED check as we use System Sender now

            }
        }
    };

  const notifySubmittedPO = async (po: PORequest, submitter: User) => {
    if (await siteApprovalIntegrationService.onRequisitionCreated(po, submitter)) {
      await sendNotification('PO_CREATED', { poId: po.displayId || po.id, requesterId: po.requesterId, amount: po.totalAmount });
    }
  };

  const createPO = async (po: PORequest) => {
    if (!currentUser) {
        alert("You must be logged in to create a request.");
        return false;
    }
    try {
        const displayId = await db.createPO({ ...po, requesterId: currentUser.id });
        const createdPo = { ...po, displayId, requesterId: currentUser.id };
        logAction('PO_CREATED', { id: displayId, amount: po.totalAmount }, { requester: po.requesterName });
        notifySubmittedPO(createdPo, currentUser).catch(console.warn);
        setPos(prev => [createdPo, ...prev]);
        setStockPos(prev => [createdPo, ...prev]);
        return true;
    } catch (error) {
        console.error('Failed to create PO:', error);
        alert(`Failed to create PO order: ${(error as Error).message}`);
        logAction('PO_CREATE_FAILED', { requesterId: po.requesterId, error: (error as Error).message });
        return false;
    }
  };

  const saveDraftPO = async (po: PORequest): Promise<boolean> => {
    if (!currentUser) { alert('You must be logged in to save a draft.'); return false; }
    try {
        const displayId = await db.createPO({ ...po, requesterId: currentUser.id });
        logAction('PO_DRAFT_SAVED', { id: displayId, amount: po.totalAmount }, { requester: po.requesterName });
        setPos(prev => [{ ...po, displayId }, ...prev]);
        return true;
    } catch (error) {
        console.error('Failed to save draft:', error);
        alert(`Failed to save draft: ${(error as Error).message}`);
        return false;
    }
  };

  const submitDraftPO = async (poId: string): Promise<void> => {
    if (!currentUser) throw new Error('You must be signed in.');
    const po = pos.find(p => p.id === poId);
    if (!po) throw new Error('Draft not found.');
    if ((po.lines || []).length === 0) throw new Error('Add at least one item before submitting for approval.');
    const event: ApprovalEvent = {
        id: crypto.randomUUID(),
        action: 'SUBMITTED',
        approverName: currentUser.name,
        date: new Date().toISOString().split('T')[0],
    };
    setPos(prev => prev.map(p => p.id === poId
        ? { ...p, status: 'PENDING_APPROVAL', approvalHistory: [...p.approvalHistory, event] }
        : p
    ));
    try {
        // Status update + approval record inserted atomically inside the RPC
        await db.submitDraftPO(poId, currentUser.name);
        logAction('PO_DRAFT_SUBMITTED', { id: poId, amount: po.totalAmount });
        notifySubmittedPO({ ...po, status: 'PENDING_APPROVAL' }, currentUser).catch(console.warn);
        await reloadData(true, true);
    } catch (e) {
        reloadData();
        logAction('PO_DRAFT_SUBMIT_FAILED', { poId, error: (e as Error).message });
        throw e;
    }
  };

  const updatePendingPO = async (
      poId: string,
      updates: {
          customerName?: string;
          reasonForRequest?: 'Depletion' | 'New Customer' | 'Other';
          comments?: string;
          concurRequestNumber?: string;
          concurPoNumber?: string;
          siteId?: string;
          lines: POLineItem[];
      }
  ) => {
      if (!currentUser) throw new Error('You must be signed in to edit a request.');

      const existing = pos.find(p => p.id === poId);
      if (!existing) throw new Error('Request not found.');

      const isAdmin = isEffectiveAdminUser(currentUser);
      const isRequesterEditable = ['PENDING_APPROVAL', 'DRAFT'].includes(existing.status) && existing.requesterId === currentUser.id;
      const canEdit = isAdmin || isRequesterEditable || hasPermission('edit_po_lines');

      if (!canEdit) {
          throw new Error('You do not have permission to edit this request.');
      }

      const normalizedLines = (updates.lines || []).map(line => {
          const quantityOrdered = Math.max(1, Math.floor(Number(line.quantityOrdered) || 0));
          const unitPrice = Math.max(0, Number(line.unitPrice) || 0);
          return {
              ...line,
              quantityOrdered,
              unitPrice,
              totalPrice: Number((quantityOrdered * unitPrice).toFixed(2)),
              concurPoNumber: updates.concurPoNumber !== undefined
                  ? (updates.concurPoNumber.trim() || undefined)
                  : line.concurPoNumber
          };
      });

      if (normalizedLines.length === 0 && existing.status !== 'DRAFT') {
          throw new Error('At least one line item is required.');
      }

      const totalAmount = Number(
          normalizedLines.reduce((sum, line) => sum + line.totalPrice, 0).toFixed(2)
      );

      try {
          await db.updatePendingPO(poId, {
              requesterId: isAdmin ? undefined : currentUser.id,
              customerName: updates.customerName,
              reasonForRequest: updates.reasonForRequest,
              comments: updates.comments,
              concurRequestNumber: updates.concurRequestNumber,
              concurPoNumber: updates.concurPoNumber,
              siteId: updates.siteId,
              lines: normalizedLines
          });

          setPos(prev => prev.map(p => {
              if (p.id !== poId) return p;
              const nextConcurPo = updates.concurPoNumber !== undefined
                  ? (updates.concurPoNumber.trim() || undefined)
                  : p.concurPoNumber;
              const nextConcurReq = updates.concurRequestNumber !== undefined
                  ? (updates.concurRequestNumber.trim() || undefined)
                  : p.concurRequestNumber;
              const matchedSite = updates.siteId ? sites.find(s => s.id === updates.siteId) : undefined;
              return {
                  ...p,
                  customerName: updates.customerName,
                  reasonForRequest: updates.reasonForRequest,
                  comments: updates.comments,
                  concurRequestNumber: nextConcurReq,
                  concurPoNumber: nextConcurPo,
                  siteId: updates.siteId !== undefined ? updates.siteId : p.siteId,
                  site: matchedSite ? matchedSite.name : p.site,
                  totalAmount: Number(totalAmount.toFixed(2)),
                  lines: normalizedLines
              };
          }));

            await reloadData(true, true);

            logAction(
                'PO_UPDATED',
                { poId, lineCount: normalizedLines.length, totalAmount },
                { status: existing.status, requesterId: existing.requesterId }
            );
        } catch (e) {
            logAction('PO_UPDATE_FAILED', { poId, error: (e as Error).message });
            reloadData(); // Force revert to DB state on failure
            throw e;
        }
  };

  const updatePOStatus = async (poId: string, status: POStatus, event: ApprovalEvent) => {
    const existing = pos.find(p => p.id === poId);
    const stagedDecision = Boolean(existing?.approvalEscalationStage && (
        (event.action === 'APPROVED' && status === 'APPROVED_PENDING_CONCUR_REQUEST')
        || (event.action === 'REJECTED' && status === 'REJECTED')
    ));
    const isApprovedStatus = !stagedDecision && (status === 'APPROVED_PENDING_CONCUR' || status === 'APPROVED_PENDING_CONCUR_REQUEST') && existing?.status === 'PENDING_APPROVAL' && event.action === 'APPROVED';
    const nowIso = new Date().toISOString();
    const expiryIso = isApprovedStatus ? new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString() : undefined;

    if (!stagedDecision) {
        setPos(prev => prev.map(p => {
            if (p.id !== poId) return p;
            return {
                ...p,
                status,
                approvalHistory: [...p.approvalHistory, event],
                ...(isApprovedStatus ? { approvedAt: nowIso, reservationExpiresAt: expiryIso } : {}),
            };
        }));
    }

    // Persist
    try {
        if (stagedDecision) {
            await db.decideStagedPOApproval(poId, event.action === 'APPROVED', event.comments);
            await reloadData(true, true);
            return;
        }

        const extraUpdates: Record<string, unknown> = {};
        if (isApprovedStatus) {
            extraUpdates.approved_at = nowIso;
            extraUpdates.reservation_expires_at = expiryIso;
        } else if (status === 'ACTIVE') {
            extraUpdates.concur_linked_at = nowIso;
            extraUpdates.reservation_expires_at = null;
        }
        await db.updatePOStatus(poId, status, extraUpdates);
        await db.addPOApproval(poId, { ...event, approverId: event.approverId || currentUser?.id });
        
        // NOTIFICATION TRIGGER
        if (status === 'APPROVED_PENDING_CONCUR' || status === 'APPROVED_PENDING_CONCUR_REQUEST') {
            const po = pos.find(p => p.id === poId);
            if (po) sendNotification('PO_APPROVED', { poId: po.displayId || po.id, approver: event.approverName });
            logAction('PO_APPROVED', { id: poId, status, reservationExpiresAt: expiryIso });
            if (po) siteApprovalIntegrationService.onPOApproved(
                { ...po, status },
                { id: currentUser?.id, name: event.approverName, role: currentUser?.role },
                isApprovedStatus
            ).catch(console.warn);
        } else if (status === 'REJECTED') {
            const po = pos.find(p => p.id === poId);
            if (po) sendNotification('PO_REJECTED', { poId: po.displayId || po.id, rejector: event.approverName });
            logAction('PO_REJECTED', { id: poId, status });
            if (po) siteApprovalIntegrationService.onPORejected({ ...po, status }, { id: currentUser?.id, name: event.approverName, role: currentUser?.role }, event.comments).catch(console.warn);
        } else if ((event.action as string) === 'ESCALATED' || (status as string) === 'ESCALATED') {
            const po = pos.find(p => p.id === poId);
            if (po) siteApprovalIntegrationService.onPOEscalated({ ...po, status }, { id: currentUser?.id, name: event.approverName, role: currentUser?.role }, event.comments).catch(console.warn);
            logAction('PO_ESCALATED', { id: poId, status });
        } else {
             logAction('PO_STATUS_CHANGE', { id: poId, status });
        }
        
        await reloadData(true, true);
    } catch (e: unknown) {
        console.error("Failed to update status", e);
        reloadData();
        logAction('PO_STATUS_UPDATE_FAILED', { poId, status, error: (e as Error).message });
        throw e; // Re-throw to allow component-level error handling
    }
  };

  const reReservePOStock = async (poId: string, approverName?: string) => {
    const userToUse = approverName || currentUser?.name || 'User';

    // Persist
    try {
        const result = await db.reReservePOStock(poId, userToUse);
        const po = pos.find(p => p.id === poId);
        if (po) {
            sendNotification('PO_APPROVED', { poId: po.displayId || po.id, approver: userToUse });
        }
        logAction('PO_STOCK_RE_RESERVED', { id: poId, approver: userToUse, newExpiry: result.reservation_expires_at });
        await reloadData(true, true);
    } catch (e: unknown) {
        console.error("Failed to re-reserve stock", e);
        await reloadData();
        logAction('PO_STOCK_RE_RESERVE_FAILED', { poId, error: (e as Error).message });
        throw e;
    }
  };

  const updatePOsNeedByDate = async (poIds: string[], needByDate: string) => {
      if (!currentUser) throw new Error('You must be signed in to update delivery dates.');
      if (!poIds || poIds.length === 0) return;

      const isAdmin = isEffectiveAdminUser(currentUser);
      if (!isAdmin && !hasPermission('edit_po_lines')) {
          throw new Error('You do not have permission to update need-by delivery dates.');
      }

      const formattedDate = needByDate ? needByDate.split('T')[0] : '';
      const poIdSet = new Set(poIds);

      // Optimistic update
      setPos(prev => prev.map(p => {
          if (!poIdSet.has(p.id)) return p;
          return {
              ...p,
              lines: p.lines.map(l => ({
                  ...l,
                  needByDate: formattedDate || undefined
              }))
          };
      }));

      try {
          await db.updatePOsNeedByDate(poIds, formattedDate);
          await reloadData(true, true);
          logAction('PO_NEED_BY_MASS_UPDATED', {
              poCount: poIds.length,
              poIds,
              needByDate: formattedDate
          });
      } catch (e) {
          console.error("Failed to mass update need-by dates:", e);
          reloadData();
          logAction('PO_NEED_BY_MASS_UPDATE_FAILED', {
              poCount: poIds.length,
              error: (e as Error).message
          });
          throw e;
      }
  };

  const updatePOLinesNeedByDate = async (poId: string, lineUpdates: { lineId: string; needByDate: string }[]) => {
      if (!currentUser) throw new Error('You must be signed in to update delivery dates.');
      if (!lineUpdates || lineUpdates.length === 0) return;

      const target = pos.find(p => p.id === poId);
      if (!target) throw new Error('Request not found.');

      const isAdmin = isEffectiveAdminUser(currentUser);
      const isRequesterEditable = ['PENDING_APPROVAL', 'DRAFT'].includes(target.status) && target.requesterId === currentUser.id;
      const canEdit = isAdmin || isRequesterEditable || hasPermission('edit_po_lines');
      if (!canEdit) {
          throw new Error('You do not have permission to update line delivery dates.');
      }

      const updateMap = new Map(lineUpdates.map(u => [u.lineId, u.needByDate ? u.needByDate.split('T')[0] : undefined]));

      // Optimistic update
      setPos(prev => prev.map(p => {
          if (p.id !== poId) return p;
          return {
              ...p,
              lines: p.lines.map(l => {
                  if (!updateMap.has(l.id)) return l;
                  return {
                      ...l,
                      needByDate: updateMap.get(l.id)
                  };
              })
          };
      }));

      try {
          await db.updateLinesNeedByDate(poId, lineUpdates);
          await reloadData(true, true);
          logAction('PO_LINES_NEED_BY_UPDATED', {
              poId,
              lineCount: lineUpdates.length
          });
      } catch (e) {
          console.error("Failed to update line need-by dates:", e);
          reloadData();
          logAction('PO_LINES_NEED_BY_UPDATE_FAILED', {
              poId,
              error: (e as Error).message
          });
          throw e;
      }
  };

  const deletePO = async (id: string) => {
      try {
          const target = pos.find(p => p.id === id);
          if (!target) throw new Error('Request not found.');

          const isAdmin = isEffectiveAdminUser(currentUser);
          const hasDeletePermission = hasPermission('delete_requests');
          const isRequesterPending = Boolean(
              currentUser &&
              target.requesterId === currentUser.id &&
              ['PENDING_APPROVAL', 'DRAFT'].includes(target.status)
          );

          if (!isAdmin && !hasDeletePermission && !isRequesterPending) {
              throw new Error('Only pending or draft requests can be deleted by the requester, or you need delete authority.');
          }

          // Optimistic remove
          setPos(prev => prev.filter(p => p.id !== id));
          
          await db.deletePO(id);
          logAction('PO_DELETED', { id });
          // sendNotification('SYSTEM', { message: `PO ${id} deleted by admin` });
      } catch (e) {
          console.error("Failed to delete PO", e);
          alert((e as Error).message || "Failed to delete PO");
          reloadData(); // Revert
          logAction('PO_DELETE_FAILED', { id, error: (e as Error).message });
          throw e;
      }
  };

  const linkConcurRequest = async (poId: string, concurRequestNumber: string) => {
      const trimmedRequestNumber = concurRequestNumber.trim();

      if (!trimmedRequestNumber) {
          alert('Please enter a valid Concur Request number.');
          return;
      }

      setPos(prev => prev.map(p => {
          if (p.id !== poId) return p;
          return { 
              ...p, 
              concurRequestNumber: trimmedRequestNumber, 
              status: 'APPROVED_PENDING_CONCUR',
              cancellationReason: undefined,
              autoCancelledAt: undefined
          };
      }));
      
      try {
          await db.linkConcurRequest(poId, trimmedRequestNumber);
          const concurPoObj = pos.find(p => p.id === poId);
          if (concurPoObj) siteApprovalIntegrationService.onConcurRequestLinked(concurPoObj, trimmedRequestNumber, currentUser ? { id: currentUser.id, name: currentUser.name, role: currentUser.role } : undefined);
          await reloadData(true, true);
          logAction('PO_CONCUR_REQUEST_LINKED', { poId, concurRequestNumber: trimmedRequestNumber });
      } catch (e: unknown) {
          console.error('Failed to link Concur Request:', e);
          const msg = e instanceof Error ? e.message : 'Unknown error';
          alert(`Failed to link Concur Request: ${msg}`);
          reloadData(true, true);
          logAction('PO_CONCUR_REQUEST_LINK_FAILED', { poId, concurRequestNumber: trimmedRequestNumber, error: msg });
      }
  };

  const linkConcurPO = async (poId: string, concurPoNumber: string) => {
      const trimmedPoNumber = concurPoNumber.trim();

      if (!trimmedPoNumber) {
          alert("Please enter a valid Concur PO number.");
          return;
      }

      // 1. Optimistic Update (Immediate Feedback)
      const nowIso = new Date().toISOString();
      setPos(prev => prev.map(p => {
          if (p.id !== poId) return p;
          const updatedLines = p.lines.map(l => ({ ...l, concurPoNumber: trimmedPoNumber }));
          return { 
              ...p, 
              lines: updatedLines, 
              concurPoNumber: trimmedPoNumber,
              concurLinkedAt: nowIso,
              reservationExpiresAt: undefined,
              cancellationReason: undefined,
              autoCancelledAt: undefined,
              status: 'ACTIVE' as POStatus 
          };
      }));
      
      try {
          await db.linkConcurPO(poId, trimmedPoNumber);
          const concurLinkedObj = pos.find(p => p.id === poId);
          if (concurLinkedObj) siteApprovalIntegrationService.onConcurPOLinked(concurLinkedObj, trimmedPoNumber, currentUser ? { id: currentUser.id, name: currentUser.name, role: currentUser.role } : undefined);
          await reloadData(true, true);
          console.log(`Successfully linked Concur PO ${trimmedPoNumber} to PO ${poId}`);
          logAction('PO_CONCUR_LINKED', { poId, concurPoNumber: trimmedPoNumber });
      } catch (e: unknown) {
          console.error("Failed to link Concur PO:", e);
          const msg = e instanceof Error ? e.message : 'Unknown error';
          alert(`Failed to link Concur PO: ${msg}`);
          // Revert state
          reloadData();
          logAction('PO_CONCUR_LINK_FAILED', { poId, concurPoNumber: trimmedPoNumber, error: msg });
      }
  };

  const addDelivery = async (poId: string, delivery: DeliveryHeader, closedLineIds: string[] = [], newLines: POLineItem[] = []) => {
    const p = pos.find(req => req.id === poId);
    if (!p) return;

    const incomingDocket = delivery.docketNumber.trim().toLowerCase();
    const incomingDate = delivery.date.split('T')[0];
    const duplicateDelivery = incomingDocket
      ? p.deliveries.find(existing =>
          existing.docketNumber.trim().toLowerCase() === incomingDocket &&
          existing.date.split('T')[0] === incomingDate
        )
      : undefined;

    if (duplicateDelivery) {
      throw new Error(`Delivery docket ${delivery.docketNumber} has already been recorded for this PO on ${incomingDate}. Edit the existing delivery instead of recording it again.`);
    }

    if (deliverySubmitLocksRef.current.has(poId)) {
      console.warn(`Delivery submission already in progress for PO ${poId}. Dropping duplicate request.`);
      return;
    }
    deliverySubmitLocksRef.current.add(poId);

    let varianceTriggered = false;

    const processedExistingLines = p.lines.map(line => {
      const deliveryLine = delivery.lines.find(dl => dl.poLineId === line.id);
      const newQtyReceived = line.quantityReceived + (deliveryLine?.quantity || 0);
      
      // Check Over-Delivery Variance
      if (newQtyReceived > line.quantityOrdered) {
          varianceTriggered = true;
      }

      // Check Short-Close Variance
      let isForceClosed = line.isForceClosed;
      if (closedLineIds.includes(line.id)) {
          if (newQtyReceived < line.quantityOrdered) {
              varianceTriggered = true;
          }
          isForceClosed = true;
      }

      return deliveryLine || closedLineIds.includes(line.id)
          ? { ...line, quantityReceived: newQtyReceived, isForceClosed } 
          : line;
    });

    const processedNewLines = newLines.map(line => {
        const deliveryLine = delivery.lines.find(dl => dl.poLineId === line.id);
        const newQtyReceived = deliveryLine?.quantity || 0;
        
        if (newQtyReceived > line.quantityOrdered) {
            varianceTriggered = true;
        }

        return { ...line, quantityReceived: newQtyReceived };
    });

    const updatedLines = [...processedExistingLines, ...processedNewLines];

    // Determine Status
    let newStatus: POStatus = 'ACTIVE';
    
    // Calculate if all items are now received
    const allLinesReceived = updatedLines.every(l => l.quantityReceived >= l.quantityOrdered);

    if (varianceTriggered) {
        newStatus = 'VARIANCE_PENDING';
    } else {
        // Standard Calculation
        newStatus = allLinesReceived ? 'RECEIVED' : 'ACTIVE';
    }

    // Optimistic Update
    setPos(prev => prev.map(req => 
        req.id === poId 
            ? { ...req, lines: updatedLines, deliveries: [...req.deliveries, delivery], status: newStatus } 
            : req
    ));

    // Persist
    try {
        // 1. Update PO Status
        await db.updatePOStatus(poId, newStatus);
        
        // 2. Update PO Lines
        const linesToUpdate = updatedLines
            .filter(l => delivery.lines.some(dl => dl.poLineId === l.id) || closedLineIds.includes(l.id) || newLines.some(nl => nl.id === l.id))
            .map(l => ({
                id: l.id,
                po_request_id: poId, // Required for upsert context usually
                item_id: l.itemId,
                item_name: l.itemName,
                sku: l.sku,
                quantity_ordered: l.quantityOrdered,
                quantity_received: l.quantityReceived,
                unit_price: l.unitPrice,
                total_price: l.totalPrice,
                is_force_closed: l.isForceClosed,
                concur_po_number: l.concurPoNumber
            }));
        
        if (linesToUpdate.length > 0) {
            await db.updatePOLines(linesToUpdate);
        }

        // 3. Create Delivery Header & Lines
        await db.createDelivery(delivery, poId);

        // NOTIFICATION TRIGGER
        sendNotification('DELIVERY_RECEIVED', { poId: poId, deliveryId: delivery.id, receivedBy: delivery.receivedBy });
        logAction('DELIVERY_ADDED', { poId, deliveryId: delivery.id, receivedBy: delivery.receivedBy, newStatus });
        
        await reloadData(true, true);
        deliverySubmitLocksRef.current.delete(poId);
    } catch (e) {
        console.error("Failed to add delivery", e);
        reloadData();
        logAction('DELIVERY_ADD_FAILED', { poId, deliveryId: delivery.id, error: (e as Error).message });
        deliverySubmitLocksRef.current.delete(poId);
        throw e;
    }
  };

  const updateFinanceInfo = async (poId: string, deliveryId: string, lineId: string, updates: Partial<DeliveryLineItem>) => {
      // Optimistic Update
      setPos(prev => prev.map(p => {
          if(p.id !== poId) return p;
          const updatedDeliveries = p.deliveries.map(d => {
              if(d.id !== deliveryId) return d;
              const updatedLines = d.lines.map(l => l.id === lineId ? { ...l, ...updates } : l);
              return { ...d, lines: updatedLines };
          });
          return { ...p, deliveries: updatedDeliveries };
      }));

      // Persistence
      try {
          await db.updateDeliveryLineFinanceInfo(lineId, updates);
          logAction('DELIVERY_FINANCE_INFO_UPDATED', { poId, deliveryId, lineId, updates: Object.keys(updates) });
      } catch (error) {
          console.error('Failed to persist finance info:', error);
          alert('Failed to save changes. Please try again.');
          reloadData(); // Revert
          logAction('DELIVERY_FINANCE_INFO_UPDATE_FAILED', { poId, deliveryId, lineId, error: (error as Error).message });
      }
  };

  const addSnapshot = async (snapshot: SupplierStockSnapshot) => {
    try {
        await db.addSnapshot(snapshot);
        setStockSnapshots(prev => [...prev, snapshot]);
        logAction('STOCK_SNAPSHOT_ADDED', { supplierId: snapshot.supplierId, snapshotDate: snapshot.snapshotDate });
    } catch (e: unknown) {
      console.error("Failed to add snapshot", e);
      reloadData();
      alert('Failed to save stock snapshot.');
      logAction('STOCK_SNAPSHOT_ADD_FAILED', { supplierId: snapshot.supplierId, error: (e as Error).message });
    }
  };

  const refreshEmailIngestionQueue = async (forcePollMailbox = false): Promise<{ success: boolean; enqueued?: number; messages?: number; error?: string }> => {
      let pollResult: { success: boolean; enqueued?: number; messages?: number; error?: string } = { success: true, enqueued: 0, messages: 0 };
      if (forcePollMailbox) {
          try {
              console.log('[EmailIngestion] Polling mailbox via ingest-supplier-email...');
              const { data, error } = await supabase.functions.invoke('ingest-supplier-email');
              if (error) {
                  console.warn('[EmailIngestion] Edge function polling failed:', error);
                  pollResult = { success: false, error: error.message };
              } else {
                  console.log('[EmailIngestion] Polling response:', data);
                  pollResult = { success: true, enqueued: data?.enqueued || 0, messages: data?.messages || 0 };
              }
          } catch (err: any) {
              console.warn('[EmailIngestion] Polling error:', err);
              pollResult = { success: false, error: err?.message || 'Polling error' };
          }
      }
      const queue = await db.getEmailIngestionQueue();
      setEmailIngestionQueue(queue);
      return pollResult;
  };

  const updateEmailIngestionItem = async (id: string, patch: Partial<EmailIngestionQueueItem>): Promise<void> => {
      await db.updateEmailIngestionItem(id, patch);
      setEmailIngestionQueue(prev => prev.map(item => item.id === id ? { ...item, ...patch } : item));
  };

  const claimEmailIngestionItem = async (id: string): Promise<boolean> => {
      const claimed = await db.claimEmailIngestionItem(id);
      if (claimed) setEmailIngestionQueue(prev => prev.map(item => item.id === id ? { ...item, status: 'PROCESSING' } : item));
      return claimed;
  };

  const downloadInboxAttachment = async (storagePath: string): Promise<Blob> => {
      return db.downloadInboxAttachment(storagePath);
  };

  const importStockSnapshot = async (supplierId: string, date: string, snapshots: SupplierStockSnapshot[]): Promise<void> => {
      try {
          await db.importStockSnapshot(supplierId, date, snapshots);
          // 1. Sync items automatically (user request: intelligent integration)
          await db.syncItemsFromSnapshots(supplierId);
          // 2. Reload all snapshots and items to ensure state consistency
          const [refreshedSnapshots, refreshedItems] = await Promise.all([
              db.getStockSnapshots(),
              db.getItems()
          ]);
          setStockSnapshots(refreshedSnapshots);
          setItems(refreshedItems);
          // 3. Update availability
          await refreshAvailability(refreshedSnapshots, undefined, refreshedItems);
          logAction('STOCK_SNAPSHOT_IMPORTED', { supplierId, date, count: snapshots.length });
      } catch (error) {
          console.error('Failed to import stock:', error);
          logAction('STOCK_SNAPSHOT_IMPORT_FAILED', { supplierId, date, error: (error as Error).message });
          throw error;
      }
  };
  
  const updateCatalogItem = async (newItem: SupplierCatalogItem) => {
    try {
        await db.updateCatalogItem(newItem);
        setCatalog(prev => {
            const exists = prev.find(c => c.id === newItem.id);
            return exists ? prev.map(c => c.id === newItem.id ? newItem : c) : [...prev, newItem];
        });
        logAction('CATALOG_ITEM_UPDATED', { itemId: newItem.id, supplierId: newItem.supplierId });
    } catch (error) {
        console.error('Failed to update catalog:', error);
        alert('Failed to update catalog item.');
        logAction('CATALOG_ITEM_UPDATE_FAILED', { itemId: newItem.id, error: (error as Error).message });
    }
  };

  const getStockBreakdown = (itemId: string, supplierId: string): StockBreakdown => {
      const item = items.find(i => i.id === itemId);
      return calculateItemRunningStock(
          itemId,
          supplierId,
          suppliers,
          mappings,
          stockSnapshots,
          stockPos,
          item?.defaultOrderMultiple || 1,
          item
      );
  };

  const getEffectiveStock = (itemId: string, supplierId: string): number => {
      if (!isStockReady || mappingRefreshError) return 0;
      const breakdown = getStockBreakdown(itemId, supplierId);
      return breakdown.availableOrderQty;
  };

  // --- Master & Mapping Logic --
  const runDataBackfill = async () => {
      if (!globalThis.confirm('This will re-calculate and overwrite normalization fields for ALL Items and Snapshots. Continue?')) return;
      try {
          setIsLoadingData(true);
          const res = await db.backfillNormalization();
          alert(`Success! Backfilled ${res.items} items and ${res.snapshots} snapshots.`);
          
          // Reload relevant state
          const [i, s] = await Promise.all([db.getItems(), db.getStockSnapshots()]);
          setItems(i);
          setStockSnapshots(s);
          logAction('DATA_BACKFILL_COMPLETED', { itemsBackfilled: res.items, snapshotsBackfilled: res.snapshots });
      } catch (e: unknown) {
          console.error(e);
          alert('Backfill Failed: ' + (e as Error).message);
          logAction('DATA_BACKFILL_FAILED', { error: (e as Error).message });
      } finally {
          setIsLoadingData(false);
      }
  };

  const refreshAvailability = async (snapshotsOverride?: SupplierStockSnapshot[], mappingsOverride?: SupplierProductMap[], itemsOverride?: Item[], strict = false, stockPosOverride?: PORequest[]) => {
    try {
        const effectiveItems = itemsOverride || items;
        const maps = enrichSupplierMappings(mappingsOverride || mappings, effectiveItems);
        const confirmed = maps.filter(m => m.mappingStatus === 'CONFIRMED');
        const snaps = snapshotsOverride || stockSnapshots;
        
        const newAvailabilityMap = new Map<string, ProductAvailability>();
        confirmed.forEach(map => {
            const item = effectiveItems.find(i => i.id === map.productId);
            if (item) {
                const breakdown = calculateItemRunningStock(
                    item.id,
                    map.supplierId,
                    suppliers,
                    maps,
                    snaps,
                    stockPosOverride ?? (stockPos.length > 0 ? stockPos : pos),
                    item.defaultOrderMultiple || 1,
                    item
                );
                
                const key = `${map.productId}:${map.supplierId}`;
                if (!newAvailabilityMap.has(key)) {
                    const existing = availability.find(a => a.productId === map.productId && a.supplierId === map.supplierId);
                    newAvailabilityMap.set(key, {
                        id: existing ? existing.id : crypto.randomUUID(), 
                        productId: item.id,
                        supplierId: map.supplierId,
                        availableUnits: breakdown.effectiveStockUnits,
                        availableOrderQty: breakdown.availableOrderQty,
                        updatedAt: new Date().toISOString()
                    } as ProductAvailability);
                }
            }
        });
        
        const finalPayload = Array.from(newAvailabilityMap.values());

        await db.upsertProductAvailability(finalPayload);
        setAvailability(finalPayload);
        logAction('PRODUCT_AVAILABILITY_REFRESHED', { count: finalPayload.length });
    } catch (e) {
        console.error('Failed to refresh availability', e);
        logAction('PRODUCT_AVAILABILITY_REFRESH_FAILED', { error: (e as Error).message });
        if (strict) throw e;
    }
  };

  const checkReservationExpiries = async () => {
      try {
          const res = await db.expireStaleReservations();
          if (res && res.cancelled_count > 0) {
              console.log(`[ReservationEngine] Cancelled ${res.cancelled_count} expired reservation(s):`, res.cancelled_items);
              logAction('RESERVATIONS_AUTO_CANCELLED', { count: res.cancelled_count, items: res.cancelled_items });
              await reloadData(true, true);
          }
      } catch (err) {
          console.warn('[ReservationEngine] Expiry sweep failed:', err);
      }
  };

  const importMasterProducts = async (newItems: Partial<Item>[], archiveMissing: boolean = false) => {
      const result = await db.upsertMasterItemsBulk(newItems, archiveMissing, currentUser?.id);
      const fresh = await db.getItems();
      setItems(fresh);
      logAction('MASTER_PRODUCTS_IMPORTED', { newItemsCount: newItems.length, archivedMissing: archiveMissing, result });
      return result;
  };

  const getMappingQueue = async (supplierId?: string) => {
      return await db.getMappingQueue(supplierId);
  };

  const getItemFieldRegistry = async () => {
      return await db.getItemFieldRegistry();
  };

  const runAutoMapping = async (supplierId: string): Promise<AutoMappingResult> => {
      if (mappingRefreshError) return { status: 'blocked_pending_recovery', message: mappingRefreshError, confirmed: 0, proposed: 0 };
      let result = { confirmed: 0, proposed: 0 };
      // A failed request may have reached the server; recovery must complete
      // the supplier item sync before stock can be made available again.
      pendingMappingSync.current.add(supplierId);
      setMappingSyncPending(true);
      setIsStockReady(false);
      try {
          result = await db.runAutoMapping(supplierId);
          await db.syncItemsFromSnapshots(supplierId);
          pendingMappingSync.current.delete(supplierId);
          setMappingSyncPending(pendingMappingSync.current.size > 0);
          await refreshMappingState();
      } catch {
          const message = 'Auto-mapping may have applied changes, but item sync or stock refresh did not complete. Do not rerun auto-mapping; retry the pending sync and refresh.';
          invalidateMappingState(message);
          return { ...result, status: 'applied_refresh_failed', message };
      }
      logAction('AUTO_MAPPING_RUN', { supplierId, result });
      return { ...result, status: 'applied' };
  };

  const refreshMappingState = async () => {
      const [freshItems, freshMappings, freshSnapshots, freshStockPos] = await Promise.all([
          db.getItems(), db.getMappings(), db.getStockSnapshots(), db.getStockAllocations()
      ]);
      await refreshAvailability(freshSnapshots, freshMappings, freshItems, true, freshStockPos);
      setItems(freshItems);
      setMappings(freshMappings);
      setStockSnapshots(freshSnapshots);
      setStockPos(freshStockPos);
      setIsStockReady(true);
      setMappingRefreshError(null);
  };

  const invalidateMappingState = (message: string) => {
      setMappings([]);
      setAvailability([]);
      setIsStockReady(false);
      setMappingRefreshError(message);
  };

  const retryMappingRefresh = async (): Promise<boolean> => {
      try {
          for (const supplierId of pendingMappingSync.current) {
              await db.syncItemsFromSnapshots(supplierId);
              pendingMappingSync.current.delete(supplierId);
          }
          setMappingSyncPending(false);
          await refreshMappingState();
          return true;
      } catch {
          setMappingSyncPending(pendingMappingSync.current.size > 0);
          invalidateMappingState('Mapping sync or refresh is still unavailable. Stock remains unavailable; retry the pending work.');
          return false;
      }
  };

  const deleteMapping = async (id: string): Promise<MappingMutationResult> => {
      if (mappingRefreshError) return { status: 'blocked_pending_recovery', message: mappingRefreshError };
      await db.deleteMapping(id);
      setIsStockReady(false);
      try {
          await refreshMappingState();
      } catch {
          const message = 'Mapping was deleted, but stock and mappings could not be refreshed. Do not repeat the deletion; retry refresh.';
          invalidateMappingState(message);
          return { status: 'applied_refresh_failed', message };
      }
      logAction('MAPPING_DELETED', { mappingId: id });
      return { status: 'applied' };
  };

  const syncItemsFromSnapshots = async (supplierId?: string) => {
      if (!supplierId) {
          // If no supplier provided, sync for all suppliers that have snapshots
          const suppliers = await db.getSuppliers();
          let totalUpdated = 0;
          for (const s of suppliers) {
              const res = await db.syncItemsFromSnapshots(s.id);
              totalUpdated += res.updated;
          }
          const freshItems = await db.getItems();
          setItems(freshItems);
          logAction('ITEMS_SYNCED_FROM_SNAPSHOTS_ALL', { totalUpdated });
          return { updated: totalUpdated };
      }
      const res = await db.syncItemsFromSnapshots(supplierId);
      const freshItems = await db.getItems();
      setItems(freshItems);
      logAction('ITEMS_SYNCED_FROM_SNAPSHOTS', { supplierId, updated: res.updated });
      return res;
  };

  const getAuditLogs = async (filters?: { startDate?: string, endDate?: string, userId?: string, actionType?: string }) => {
    return await db.getAuditLogs(filters);
  };

  const logAction = async (actionType: string, summary: Record<string, unknown>, details: Record<string, unknown> = {}) => {
      if (!currentUser) return;
      try {
          await db.createAuditLog({
              actionType,
              performedBy: currentUser.id,
              summary,
              details
          });
      } catch (e) {
          console.error("Failed to log action", e);
          // Non-blocking
      }
  };


  
  const generateMappings = async (): Promise<MappingMutationResult> => {
       if (mappingRefreshError) return { status: 'blocked_pending_recovery', message: mappingRefreshError };
       console.warn('generateMappings is deprecated. Use runAutoMapping(supplierId)');
       const suppliers = await db.getSuppliers();
       setIsStockReady(false);
       try {
           for (const sup of suppliers) await db.runAutoMapping(sup.id);
           await refreshMappingState();
       } catch {
           const message = 'Batch auto-mapping may have applied changes, but stock and mappings could not be refreshed. Do not rerun the batch; retry refresh.';
           invalidateMappingState(message);
           return { status: 'applied_refresh_failed', message };
       }
       logAction('GENERATE_MAPPINGS_DEPRECATED_CALL', { message: 'Called deprecated function' });
       return { status: 'applied' };
  };

  const upsertMapping = async (mapping: SupplierProductMap): Promise<MappingMutationResult> => {
        if (mappingRefreshError) return { status: 'blocked_pending_recovery', message: mappingRefreshError };
        await db.upsertMapping(mapping);
        setIsStockReady(false);
        try {
            await refreshMappingState();
        } catch {
            const message = 'Mapping was saved, but stock and mappings could not be refreshed. Do not repeat the save; retry refresh.';
            invalidateMappingState(message);
            return { status: 'applied_refresh_failed', message };
        }
        logAction('MAPPING_UPSERTED', { mappingId: mapping.id, productId: mapping.productId, supplierId: mapping.supplierId, status: mapping.mappingStatus });
        return { status: 'applied' };
  };

  const addItem = async (item: Item) => {
        try {
            await db.addItem(item);
            setItems(prev => [...prev, item]);
            logAction('ITEM_ADDED', { itemId: item.id, name: item.name });
        } catch (e) {
            console.error("AppContext: Failed to add item", e);
            alert("Failed to add item. Check console for details.");
            logAction('ITEM_ADD_FAILED', { name: item.name, error: (e as Error).message });
            throw e;
        }
  };
  const updateItem = async (item: Item, updatePrice = false) => {
        try {
            const unitPrice = await db.updateItem(item, updatePrice);
            setItems(prev => prev.map(i => i.id === item.id ? { ...item, unitPrice } : i));
            logAction('ITEM_UPDATED', { itemId: item.id, name: item.name });
        } catch (e) {
             console.error("AppContext: Failed to update item", e);
             alert("Failed to update item. Check console for details.");
             logAction('ITEM_UPDATE_FAILED', { itemId: item.id, error: (e as Error).message });
             throw e;
        }
  };
  const deleteItem = async (itemId: string) => {
        try {
            await db.deleteItem(itemId);
            setItems(prev => prev.filter(i => i.id !== itemId));
            logAction('ITEM_DELETED', { itemId });
        } catch (e) {
             console.error(e);
             alert("Failed to delete item");
             logAction('ITEM_DELETE_FAILED', { itemId, error: (e as Error).message });
        }
  };

  const archiveItem = async (itemId: string) => {
        try {
            await db.archiveItem(itemId);
            setItems(prev => prev.map(i => i.id === itemId ? { ...i, activeFlag: false } : i));
            logAction('ITEM_ARCHIVED', { itemId });
        } catch (e) {
             console.error(e);
             alert("Failed to archive item");
             logAction('ITEM_ARCHIVE_FAILED', { itemId, error: (e as Error).message });
        }
  };

  const reactivateItem = async (itemId: string) => {
        try {
            await db.reactivateItem(itemId);
            setItems(prev => prev.map(i => i.id === itemId ? { ...i, activeFlag: true } : i));
            logAction('ITEM_REACTIVATED', { itemId });
        } catch (e) {
             console.error(e);
             alert("Failed to restore item");
             logAction('ITEM_REACTIVATE_FAILED', { itemId, error: (e as Error).message });
        }
  };

  const addSupplier = async (s: Supplier) => {
        try {
            const normalizedSupplier = { ...s, contacts: normalizeSupplierContacts(s) };
            const existing = suppliers.find(supplier => canonicalSupplierName(supplier.name) === canonicalSupplierName(normalizedSupplier.name));
            if (existing) {
                const mergedSupplier = mergeSupplierRecords(existing, normalizedSupplier);
                await db.updateSupplier(mergedSupplier);
                setSuppliers(prev => prev.map(current => current.id === mergedSupplier.id ? mergedSupplier : current));
                return;
            }
            await db.addSupplier(normalizedSupplier);
            setSuppliers(prev => [...prev, normalizedSupplier]);
        } catch (e) {
             console.error(e);
             alert("Failed to add supplier");
        }
  };
  const updateSupplier = async (s: Supplier) => {
        try {
            const normalizedSupplier = { ...s, contacts: normalizeSupplierContacts(s) };
            await db.updateSupplier(normalizedSupplier);
            setSuppliers(prev => prev.map(existing => existing.id === normalizedSupplier.id ? normalizedSupplier : existing));
        } catch (e) {
             console.error(e);
             alert("Failed to update supplier");
        }
  };
  const deleteSupplier = async (id: string) => {
        try {
            await db.deleteSupplier(id);
            setSuppliers(prev => prev.filter(s => s.id !== id));
        } catch (e) {
             console.error(e);
             alert("Failed to delete supplier");
        }
  };

  const addSite = async (s: Site) => {
        try {
            await db.addSite(s);
            setSites(prev => [...prev, s]);
        } catch (e) {
             console.error(e);
             alert("Failed to add site");
        }
  };
  const updateSite = async (s: Site) => {
        try {
            await db.updateSite(s);
            setSites(prev => prev.map(existing => existing.id === s.id ? s : existing));
        } catch (e) {
             console.error(e);
             alert("Failed to update site");
        }
  };
  const deleteSite = async (id: string) => {
        try {
            await db.deleteSite(id);
            setSites(prev => prev.filter(s => s.id !== id));
        } catch (e) {
             console.error(e);
             alert("Failed to delete site");
        }
  };


    // --- Catalog Management ---
    const getAttributeOptions = async (type?: string) => {
        try {
            const options = await db.getAttributeOptions(type);
             // If fetching all, update global state
            if (!type) {
                setAttributeOptions(options);
            }
            return options;
        } catch (e) {
            console.error(e);
            return [];
        }
    };

    const upsertAttributeOption = async (option: Partial<AttributeOption>) => {
        try {
            await db.upsertAttributeOption(option);
            // Refresh local state
            const updated = await db.getAttributeOptions();
            setAttributeOptions(updated);
        } catch (e) {
            console.error('Failed to save attribute option:', e);
            throw e; // Re-throw so the UI can show a specific error
        }
    };

    const deleteAttributeOption = async (id: string) => {
        try {
            await db.deleteAttributeOption(id);
             // Refresh local state
             setAttributeOptions(prev => prev.filter(o => o.id !== id));
        } catch (e) {
            console.error(e);
            alert("Failed to delete attribute option");
        }
    };

  const idleCountdownLabel = idleSecondsRemaining === null
      ? ''
      : `${Math.floor(idleSecondsRemaining / 60)}:${String(idleSecondsRemaining % 60).padStart(2, '0')}`;


  // Periodic background sweep for expired reservations (runs on auth and every 60s)
  useEffect(() => {
      if (!isAuthenticated) return;
      checkReservationExpiries();
      const interval = setInterval(() => {
          checkReservationExpiries();
          void reloadData(true, true);
      }, 60 * 1000);
      return () => clearInterval(interval);
  }, [isAuthenticated, reloadData]);

  // --- Context Value Memoization ---
  const contextValue = React.useMemo(() => ({
    currentUser, isAuthenticated, activeSiteIds, setActiveSiteIds, siteName, login, logout, isLoadingAuth, isPendingApproval, isLoadingData,
    users, updateUserRole, updateUserAccess, addUser, archiveUser, reinstateUser, reloadData,
    roles, permissions: [], hasPermission, createRole, updateRole, deleteRole, isUserAdmin,
    canApproveAmount, canCreateOrderAmount, canReceiveOrder, canApproveOrder, getUserAuthorityLimits,
    teamsWebhookUrl, updateTeamsWebhook,
    inboundEmailAddress, updateInboundEmailAddress,
    stockPos, isStockReady: isStockReady && !mappingRefreshError,
    pos: filteredPos, allPos: pos, focusLinkedRequest, linkedRequestLoading, // Only detail sees the focused order.
    suppliers, items, sites, userSites, catalog, stockSnapshots,
    emailIngestionQueue, refreshEmailIngestionQueue, updateEmailIngestionItem, claimEmailIngestionItem, downloadInboxAttachment,
    mappings, mappingRefreshError, mappingSyncPending, retryMappingRefresh, availability: mappingRefreshError ? [] : availability, attributeOptions,

    // Methods
    importMasterProducts, generateMappings, updateMapping: upsertMapping, refreshAvailability, runDataBackfill,
    workflowSteps, updateWorkflowStep, addWorkflowStep, deleteWorkflowStep,
    notificationRules, upsertNotificationRule, deleteNotificationRule,
    notifications, unreadNotificationCount, isNotificationDrawerOpen, setIsNotificationDrawerOpen, isNotificationPrefsOpen, setIsNotificationPrefsOpen, refreshNotifications,
    notificationPopups, dismissNotificationPopup, triggerNotificationPopup,
    theme, setTheme, branding, updateBranding,
    createPO, saveDraftPO, submitDraftPO, updatePendingPO, updatePOStatus, reReservePOStock, linkConcurPO, addDelivery, updateFinanceInfo,
    updateProfile, switchRole, authSessionId, saveFeatureUpdatesPreference,
    addSnapshot, importStockSnapshot, updateCatalogItem, upsertProductMaster: importMasterProducts,
    getAttributeOptions, upsertAttributeOption, deleteAttributeOption,
    getEffectiveStock,
    getStockBreakdown,
    checkReservationExpiries,
    addItem, updateItem, deleteItem, archiveItem, reactivateItem,
    addSupplier, updateSupplier, deleteSupplier,
    addSite, updateSite, deleteSite,
    
    // New Admin Caps
    getItemFieldRegistry,
    runAutoMapping,
    getMappingQueue,
    deleteMapping,
    syncItemsFromSnapshots,
    getAuditLogs,
    logAction,
    resendWelcomeEmail,
    sendWelcomeEmail,

    getDirectoryService: () => {
        return Promise.resolve(new DirectoryService(supabase));
    },

    searchDirectory: async (query: string, siteIdOverride?: string) => {
        // Updated to use DirectoryService (Edge Function)
        const activeSiteId = activeSiteIds[0];
        // Logic: Search should be scoped to current context if possible.
        const siteId = siteIdOverride || activeSiteId || currentUser?.siteIds?.[0] || 'global';
        
        const svc = new DirectoryService(supabase);
        return await svc.searchDirectory(query, siteId);
    },
    linkConcurRequest,
    sendNotification,
    deletePO,
    updatePOsNeedByDate,
    updatePOLinesNeedByDate,

    featureFlags,
    updateFeatureFlag: async (key: keyof FeatureFlags, value: boolean) => {
        await db.updateFeatureFlag(key, value);
        setFeatureFlags(prev => ({ ...prev, [key]: value }));
    },

    marginThresholds,
    updateMarginThresholds: async (thresholds: Partial<MarginThresholds>) => {
        await db.updateMarginThresholds(thresholds);
        setMarginThresholds(prev => ({ ...prev, ...thresholds }));
    },

    cachedReports,
    cachedRunTimes,
    setReportCache
  }), [
    currentUser, isAuthenticated, authSessionId, activeSiteIds, isLoadingAuth, isPendingApproval, isLoadingData,
    users, roles, teamsWebhookUrl, inboundEmailAddress, theme, branding,
    filteredPos, pos, focusLinkedRequest, linkedRequestLoading, stockPos, isStockReady, mappingRefreshError, mappingSyncPending, suppliers, items, sites, catalog, stockSnapshots, mappings, availability, attributeOptions,
    workflowSteps, notificationRules,
    notifications, unreadNotificationCount, isNotificationDrawerOpen, isNotificationPrefsOpen, refreshNotifications,
    notificationPopups, dismissNotificationPopup, triggerNotificationPopup,
    reloadData, siteName, featureFlags, marginThresholds, cachedReports, cachedRunTimes, setReportCache,
    canApproveAmount, canCreateOrderAmount, canReceiveOrder, canApproveOrder, getUserAuthorityLimits
  ]);

  return (
    <AppContext.Provider value={contextValue}>
      {children}
      {isAuthenticated && idleSecondsRemaining !== null && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/55 backdrop-blur-sm p-4">
          <div className="w-full max-w-md rounded-3xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-[#1e2029] shadow-2xl p-6">
            <div className="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center mb-4">
              <svg viewBox="0 0 24 24" className="w-6 h-6 fill-none stroke-current stroke-2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l4 2" />
                <circle cx="12" cy="12" r="9" />
              </svg>
            </div>
            <h2 className="text-xl font-bold text-gray-900 dark:text-white">Session timing out soon</h2>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-300 leading-6">
              We&apos;ll sign you out after <span className="font-semibold text-gray-900 dark:text-white">{idleCountdownLabel}</span> of inactivity.
              Eligible in-progress drafts will stay available for your account until you save them.
            </p>
            <div className="mt-6 flex flex-col-reverse sm:flex-row gap-3">
              <button
                type="button"
                onClick={() => logout('manual')}
                className="flex-1 rounded-2xl border border-gray-200 dark:border-gray-700 px-4 py-3 text-sm font-semibold text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/5 transition-colors"
              >
                Sign Out Now
              </button>
              <button
                type="button"
                onClick={handleStaySignedIn}
                className="flex-1 rounded-2xl bg-[var(--color-brand)] px-4 py-3 text-sm font-semibold text-white shadow-lg shadow-[var(--color-brand)]/20 hover:opacity-95 transition-opacity"
              >
                Stay Signed In
              </button>
            </div>
          </div>
        </div>
      )}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used within AppProvider');
  return context;
};
