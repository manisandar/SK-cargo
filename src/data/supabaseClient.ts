import { createClient, SupabaseClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey);

const PERSIST_PREF_KEY = 'sk_auth_persist_mode';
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
        if (k && (k.startsWith('sb-') || k === PERSIST_PREF_KEY)) {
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
