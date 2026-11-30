import React, { createContext, useContext } from 'react';
import { IRepository } from './repository';
import { LocalRepository } from './localRepository';
import { SupabaseRepository } from './supabaseRepository';
import { isSupabaseConfigured } from './supabaseClient';

// Switchable Repository Provider:
// Uses SupabaseRepository when VITE_DATA_BACKEND=supabase and Supabase env vars are set.
const useSupabase =
  import.meta.env.VITE_DATA_BACKEND === 'supabase' && isSupabaseConfigured;

export const repository: IRepository = useSupabase
  ? new SupabaseRepository()
  : new LocalRepository();

const RepositoryContext = createContext<IRepository>(repository);

export const RepositoryProvider: React.FC<{
  children: React.ReactNode;
  repo?: IRepository;
}> = ({ children, repo = repository }) => {
  return (
    <RepositoryContext.Provider value={repo}>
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
