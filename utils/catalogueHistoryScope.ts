export type CatalogueHistory = {
  key: string;
  status: 'loading' | 'ready' | 'error';
  dates: Record<string, string>;
};

export function catalogueHistoryScope(userId: string | null | undefined, sessionId: string | null | undefined, siteIds: string[]): string {
  return JSON.stringify([userId ?? null, sessionId ?? null, [...siteIds].sort()]);
}

export function scopedCatalogueHistory(state: CatalogueHistory, key: string): CatalogueHistory {
  return state.key === key ? state : { key, status: 'loading', dates: {} };
}
