import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { StaffUser } from '../types';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

const PERSIST_PREF_KEY = 'sk_auth_persist_mode';
const STAFF_PROFILE_CACHE_KEY = 'sk_staff_profile_v1';
export const AUTH_SYNC_STORAGE_KEY = 'sk_auth_session_sync';

let preferPersistentStorage = true;
try {
  if (typeof window !== 'undefined') {
    const saved = window.sessionStorage.getItem(PERSIST_PREF_KEY);
    if (saved === 'session') preferPersistentStorage = false;
  }
} catch {
  // Ignore storage access errors in restricted contexts
}

/**
 * Sets whether the Supabase auth session should persist across browser restarts
 * (localStorage) or expire when the browser/tab closes (sessionStorage).
 */
export function setSessionPersistence(rememberMe: boolean): void {
  preferPersistentStorage = rememberMe;
  if (typeof window === 'undefined') return;
  try {
    if (rememberMe) {
      window.sessionStorage.removeItem(PERSIST_PREF_KEY);
    } else {
      window.sessionStorage.setItem(PERSIST_PREF_KEY, 'session');
    }
  } catch {
    // Non-fatal
  }
}

const adaptiveAuthStorage = {
  getItem(key: string): string | null {
    if (typeof window === 'undefined') return null;
    try {
      const fromSession = window.sessionStorage.getItem(key);
      if (fromSession !== null) return fromSession;
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    if (typeof window === 'undefined') return;
    try {
      if (preferPersistentStorage) {
        window.localStorage.setItem(key, value);
        window.sessionStorage.removeItem(key);
      } else {
        window.sessionStorage.setItem(key, value);
        window.localStorage.removeItem(key);
      }
    } catch {
      // Non-fatal
    }
  },
  removeItem(key: string): void {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.removeItem(key);
      window.sessionStorage.removeItem(key);
    } catch {
      // Non-fatal
    }
  },
};

/**
 * Deterministically clears all local Supabase auth tokens and legacy browser image caches
 * even when the device is offline or the network signOut call fails.
 */
export function clearSupabaseLocalSession(): void {
  if (typeof window === 'undefined') return;
  try {
    const clearMatching = (storage: Storage) => {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && (k.startsWith('sb-') || k === PERSIST_PREF_KEY || k === STAFF_PROFILE_CACHE_KEY)) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) storage.removeItem(k);
    };
    clearMatching(window.localStorage);
    clearMatching(window.sessionStorage);
  } catch {
    // Non-fatal
  }

  // Purge legacy broad Workbox image cache so private photos can never persist after logout
  try {
    if ('caches' in window) {
      void window.caches.delete('images-cache');
    }
  } catch {
    // Non-fatal
  }
}

/**
 * Stores a lightweight, session-scoped (sessionStorage-only) staff profile snapshot
 * so page refreshes can render the shell and start loading data in parallel while
 * `staff_users` is re-verified in the background. RLS still enforces all authorization
 * on the server for every request.
 */
export function writeCachedStaffProfile(user: StaffUser | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!user) {
      window.sessionStorage.removeItem(STAFF_PROFILE_CACHE_KEY);
      return;
    }
    const snapshot: StaffUser = {
      id: user.id,
      email: user.email,
      username: user.username,
      name: user.name,
      role: user.role,
      is_owner: Boolean(user.is_owner),
      is_active: user.is_active !== false,
      created_at: user.created_at,
    };
    window.sessionStorage.setItem(STAFF_PROFILE_CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // Non-fatal
  }
}

/**
 * Reads the cached staff profile ONLY when an active local Supabase auth session
 * exists for the exact same user ID (zero network requests).
 */
export async function readCachedStaffProfileForSession(): Promise<StaffUser | null> {
  if (typeof window === 'undefined' || !isSupabaseConfigured) return null;
  try {
    const raw = window.sessionStorage.getItem(STAFF_PROFILE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StaffUser | null;
    if (!parsed || !parsed.id || parsed.is_active === false) return null;

    const { data } = await getSupabaseClient().auth.getSession();
    const sessionUser = data?.session?.user;
    if (!sessionUser || sessionUser.id !== parsed.id) {
      window.sessionStorage.removeItem(STAFF_PROFILE_CACHE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Notifies other open tabs on the same origin about login/logout events so shared devices
 * immediately clear caches and sync session state across all tabs.
 */
export function broadcastAuthSessionEvent(type: 'login' | 'logout'): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(AUTH_SYNC_STORAGE_KEY, `${type}:${Date.now()}`);
  } catch {
    // Non-fatal
  }
}

let clientInstance: SupabaseClient | null = null;

/**
 * Returns the singleton Supabase browser client.
 * - Uses publishable/anon key protected by strict Row Level Security (RLS).
 * - Honors the user's "Stay logged in" preference (localStorage vs sessionStorage).
 * - Never opens Realtime channels (zero WebSocket overhead on Free Tier).
 */
export function getSupabaseClient(): SupabaseClient {
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error(
      'Application backend configuration is missing. Contact the system administrator.'
    );
  }
  if (!clientInstance) {
    clientInstance = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        storage: adaptiveAuthStorage,
        autoRefreshToken: true,
        detectSessionInUrl: false,
      },
    });
  }
  return clientInstance;
}
