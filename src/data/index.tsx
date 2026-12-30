import React, { createContext, useContext, useEffect, useState } from 'react';
import { IRepository } from './repository';
import { SupabaseRepository } from './supabaseRepository';
import { isSupabaseConfigured } from './supabaseClient';

const useSupabase =
  import.meta.env.VITE_DATA_BACKEND === 'supabase' && isSupabaseConfigured;

/** True while the app runs on the local demo data (dev only). The live build fails closed without Supabase. */
export const isDemoData = !useSupabase && !import.meta.env.PROD;

const isProductionMisconfigured = import.meta.env.PROD && !useSupabase;

const supabaseRepoInstance: IRepository | null = useSupabase
  ? new SupabaseRepository()
  : null;

const RepositoryContext = createContext<IRepository | null>(supabaseRepoInstance);

export const RepositoryProvider: React.FC<{
  children: React.ReactNode;
  repo?: IRepository;
}> = ({ children, repo }) => {
  const [activeRepo, setActiveRepo] = useState<IRepository | null>(
    () => repo ?? supabaseRepoInstance
  );

  useEffect(() => {
    if (repo) {
      setActiveRepo(repo);
      return;
    }
    if (supabaseRepoInstance) {
      setActiveRepo(supabaseRepoInstance);
      return;
    }
    // Fail closed in production — NEVER fall back to local/demo IndexedDB repository!
    if (import.meta.env.PROD) {
      return;
    }
    // Development-only dynamic import so LocalRepository, Dexie, and seedData are
    // completely tree-shaken out of production bundles.
    let cancelled = false;
    import('./localRepository').then((mod) => {
      if (!cancelled) {
        setActiveRepo(new mod.LocalRepository());
      }
    });
    return () => {
      cancelled = true;
    };
  }, [repo]);

  if (!repo && isProductionMisconfigured) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#FAF9F6] dark:bg-slate-950 p-6">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-900/60 rounded-2xl p-6 text-center space-y-2 shadow-sm">
          <h1 className="text-base font-black text-rose-700 dark:text-rose-400">
            Service Configuration Required
          </h1>
          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            SK Cargo cannot connect to its production backend because required environment
            configuration is missing. Please contact your system administrator.
          </p>
        </div>
      </div>
    );
  }

  if (!activeRepo) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#FAF9F6] dark:bg-slate-900 text-slate-500 text-xs font-semibold">
        Loading SK Cargo...
      </div>
    );
  }

  return (
    <RepositoryContext.Provider value={activeRepo}>
      {children}
    </RepositoryContext.Provider>
  );
};

export const useRepository = (): IRepository => {
  const context = useContext(RepositoryContext);
  if (!context) {
    throw new Error('useRepository must be used within a RepositoryProvider');
  }
  return context;
};

export * from './repository';
export * from '../types';
