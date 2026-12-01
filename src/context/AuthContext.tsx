import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { StaffUser } from '../types';
import { useRepository } from '../data';
import { clearAllClientCaches } from '../utils/inMemoryCache';
import {
  AUTH_SYNC_STORAGE_KEY,
  broadcastAuthSessionEvent,
  clearSupabaseLocalSession,
  readCachedStaffProfileForSession,
  writeCachedStaffProfile,
} from '../data/supabaseClient';

interface AuthContextType {
  user: StaffUser | null;
  loading: boolean;
  login: (identifier: string, password?: string, rememberMe?: boolean) => Promise<StaffUser>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const repository = useRepository();
  const [user, setUser] = useState<StaffUser | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  const refreshUser = useCallback(async () => {
    try {
      // Fast parallel startup: if a verified session-scoped staff profile exists for
      // the active auth session, render immediately so the initial page data fetch
      // runs in parallel with live staff_users verification.
      const cachedProfile = await readCachedStaffProfileForSession();
      if (cachedProfile) {
        setUser(cachedProfile);
        setLoading(false);
      }

      // Production-ready initialization: never auto-inject sample parcels/customers/couriers.
      await repository.seedInitialData();
      const currentUser = await repository.getCurrentUser();
      writeCachedStaffProfile(currentUser);
      setUser(currentUser);
    } catch {
      writeCachedStaffProfile(null);
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, [repository]);

  useEffect(() => {
    // Clean up legacy broad Workbox image cache on boot so private images cannot persist
    try {
      if (typeof window !== 'undefined' && 'caches' in window) {
        void window.caches.delete('images-cache');
      }
    } catch {
      // Non-fatal
    }
    refreshUser();
  }, [refreshUser]);

  // Cross-tab logout & account-switch synchronization for shared devices
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleStorage = (e: StorageEvent) => {
      if (e.key === AUTH_SYNC_STORAGE_KEY && e.newValue) {
        clearAllClientCaches();
        writeCachedStaffProfile(null);
        if (e.newValue.startsWith('logout:')) {
          clearSupabaseLocalSession();
          setUser(null);
        } else {
          void refreshUser();
        }
      } else if (e.key && e.key.startsWith('sb-') && e.newValue === null) {
        // Supabase auth token removed in another tab
        clearAllClientCaches();
        writeCachedStaffProfile(null);
        setUser(null);
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, [refreshUser]);

  const login = async (identifier: string, password?: string, rememberMe: boolean = true): Promise<StaffUser> => {
    clearAllClientCaches(); // Purge cache on user login/switch
    writeCachedStaffProfile(null);
    const loggedUser = await repository.login(identifier, password, rememberMe);
    writeCachedStaffProfile(loggedUser);
    setUser(loggedUser);
    broadcastAuthSessionEvent('login');
    return loggedUser;
  };

  const logout = async (): Promise<void> => {
    clearAllClientCaches(); // Purge all in-memory signed URLs and query caches immediately
    writeCachedStaffProfile(null);
    setUser(null);
    try {
      await repository.logout();
    } catch {
      // Deterministic logout: local session is still wiped even when offline or network fails
    } finally {
      clearAllClientCaches();
      writeCachedStaffProfile(null);
      clearSupabaseLocalSession();
      broadcastAuthSessionEvent('logout');
    }
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

