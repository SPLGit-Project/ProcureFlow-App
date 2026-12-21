/**
 * Drop-in Self-Hosted DB01/PostgREST BFF client adapter.
 * Activated when VITE_BACKEND_MODE=selfhost (leaving Supabase default untouched until cutover).
 * Uses PostgrestClient from @supabase/postgrest-js (bundled with @supabase/supabase-js)
 * against same-origin /rest/v1 with HttpOnly cookie auth (zero browser API keys).
 */
import { createClient } from '@supabase/supabase-js';

export function createSelfHostClient() {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:8080';

  // Reuse PostgREST query builder from @supabase/supabase-js pointed at same-origin BFF
  const base = createClient(origin, 'selfhost-cookie-session', {
    global: {
      fetch: (input, init = {}) =>
        fetch(input, { ...init, credentials: 'include' }),
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });

  const authListeners = new Set<(event: string, session: any) => void>();

  const fetchSession = async () => {
    try {
      const res = await fetch(`${origin}/api/auth/session`, { credentials: 'include' });
      if (!res.ok) return { user: null, session: null };
      return await res.json();
    } catch {
      return { user: null, session: null };
    }
  };

  const auth = {
    async getSession() {
      const data = await fetchSession();
      return { data: { session: data.session }, error: null };
    },
    async getUser() {
      const data = await fetchSession();
      return { data: { user: data.user }, error: null };
    },
    onAuthStateChange(callback: (event: string, session: any) => void) {
      authListeners.add(callback);
      void fetchSession().then((data) => {
        callback(data.session ? 'INITIAL_SESSION' : 'SIGNED_OUT', data.session);
      });
      return {
        data: {
          subscription: {
            unsubscribe: () => authListeners.delete(callback),
          },
        },
      };
    },
    async signInWithOAuth(opts?: { options?: { redirectTo?: string } }) {
      const returnTo = opts?.options?.redirectTo
        ? new URL(opts.options.redirectTo, origin).pathname
        : window.location.pathname;
      window.location.href = `${origin}/api/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
      return { data: { provider: 'azure', url: `${origin}/api/auth/login` }, error: null };
    },
    async signOut() {
      await fetch(`${origin}/api/auth/logout`, { method: 'POST', credentials: 'include' });
      for (const cb of authListeners) cb('SIGNED_OUT', null);
      return { error: null };
    },
    async setSession() {
      return { data: { session: null, user: null }, error: null };
    },
    async updateUser(attributes?: { data?: Record<string, any> }) {
      try {
        const res = await fetch(`${origin}/api/auth/user`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: attributes?.data || {} }),
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) {
          return { data: { user: null }, error: new Error(payload?.error || `HTTP ${res.status}`) };
        }
        return { data: { user: payload.user || null }, error: null };
      } catch (error) {
        return { data: { user: null }, error };
      }
    },
  };

  const functions = {
    async invoke(name: string, options?: { body?: any; headers?: Record<string, string> }) {
      try {
        const res = await fetch(`${origin}/api/functions/${encodeURIComponent(name)}`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
          body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
        const text = await res.text();
        let data: any = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (!res.ok) return { data: null, error: new Error(data?.error || `HTTP ${res.status}`) };
        return { data, error: null };
      } catch (error) {
        return { data: null, error };
      }
    },
  };

  const storage = {
    from(bucket: string) {
      const urlFor = (path: string) =>
        `${origin}/api/storage/${encodeURIComponent(bucket)}/${path.split('/').map(encodeURIComponent).join('/')}`;
      return {
        async download(path: string) {
          const res = await fetch(urlFor(path), { credentials: 'include' });
          if (!res.ok) return { data: null, error: new Error(`Storage download failed (${res.status})`) };
          return { data: await res.blob(), error: null };
        },
        async upload(path: string, fileBody: Blob | File | ArrayBuffer | Uint8Array) {
          const res = await fetch(urlFor(path), { method: 'POST', credentials: 'include', body: fileBody as BodyInit });
          if (!res.ok) return { data: null, error: new Error(`Storage upload failed (${res.status})`) };
          return { data: { path }, error: null };
        },
        async remove(paths: string[]) {
          for (const p of paths) {
            await fetch(urlFor(p), { method: 'DELETE', credentials: 'include' });
          }
          return { data: paths, error: null };
        },
        getPublicUrl(path: string) {
          return { data: { publicUrl: urlFor(path) } };
        },
        async createSignedUrl(path: string, _expiresIn?: number, options?: { download?: boolean | string }) {
          const suffix = options?.download ? '?download=1' : '';
          return { data: { signedUrl: `${urlFor(path)}${suffix}` }, error: null };
        },
        async createSignedUrls(paths: string[], _expiresIn?: number, options?: { download?: boolean | string }) {
          const suffix = options?.download ? '?download=1' : '';
          return {
            data: paths.map((path) => ({
              path,
              signedUrl: `${urlFor(path)}${suffix}`,
              error: null,
            })),
            error: null,
          };
        },
      };
    },
  };

  return {
    from: base.from.bind(base),
    rpc: base.rpc.bind(base),
    auth,
    functions,
    storage,
    channel: () => ({ on: () => ({ subscribe: () => ({}) }), subscribe: () => ({}) }),
    removeChannel: () => Promise.resolve('ok'),
  };
}
