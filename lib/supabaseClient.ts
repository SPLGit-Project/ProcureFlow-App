
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createSelfHostClient } from './selfHostClient';

export const backendMode =
  (import.meta.env.VITE_BACKEND_MODE || 'supabase').toLowerCase() === 'selfhost'
    ? 'selfhost'
    : 'supabase';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (backendMode === 'supabase' && (!supabaseUrl || !supabaseAnonKey)) {
  throw new Error('Missing Supabase environment variables');
}

const placeholderValuePattern = /dummy|example|your_supabase_project_url/i;

export const isSupabaseConfigured =
  backendMode === 'selfhost' ||
  (Boolean(supabaseUrl) &&
    Boolean(supabaseAnonKey) &&
    !placeholderValuePattern.test(supabaseUrl) &&
    !placeholderValuePattern.test(supabaseAnonKey));

export const supabase: SupabaseClient<any, 'public', any> = (
  backendMode === 'selfhost'
    ? createSelfHostClient()
    : createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
          flowType: 'implicit',
          detectSessionInUrl: true,
          autoRefreshToken: true,
          persistSession: true,
          storage: window.localStorage,
        },
      })
) as SupabaseClient<any, 'public', any>;
