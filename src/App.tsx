import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { RepositoryProvider } from './data';
import { AuthProvider, useAuth } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { DialogProvider } from './context/DialogContext';
import { DateFilterProvider } from './context/DateFilterContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Layout } from './components/Layout';
import { AppShellSkeleton, BlankSkeleton } from './components/AppSkeleton';

// Route-level code splitting so visitors only download the chunk for the screen they open
const LandingScreen = lazy(() =>
  import('./screens/LandingScreen').then((m) => ({ default: m.LandingScreen }))
);
const LoginScreen = lazy(() =>
  import('./screens/LoginScreen').then((m) => ({ default: m.LoginScreen }))
);
const ParcelsScreen = lazy(() =>
  import('./screens/ParcelsScreen').then((m) => ({ default: m.ParcelsScreen }))
);
const RepackingScreen = lazy(() =>
  import('./screens/RepackingScreen').then((m) => ({ default: m.RepackingScreen }))
);
const CouriersScreen = lazy(() =>
  import('./screens/CouriersScreen').then((m) => ({ default: m.CouriersScreen }))
);
const CustomersScreen = lazy(() =>
  import('./screens/CustomersScreen').then((m) => ({ default: m.CustomersScreen }))
);
const LoadingSheetScreen = lazy(() =>
  import('./screens/LoadingSheetScreen').then((m) => ({ default: m.LoadingSheetScreen }))
);
const AdminDashboardScreen = lazy(() =>
  import('./screens/admin/AdminDashboardScreen').then((m) => ({ default: m.AdminDashboardScreen }))
);
const AuditLogsScreen = lazy(() =>
  import('./screens/admin/AuditLogsScreen').then((m) => ({ default: m.AuditLogsScreen }))
);
const StaffManagementScreen = lazy(() =>
  import('./screens/admin/StaffManagementScreen').then((m) => ({ default: m.StaffManagementScreen }))
);

// While a screen's code downloads. Pages inside the app frame have their own
// page-area skeleton in Layout.tsx; this covers the first load of any route.
const RouteFallback: React.FC = () => {
  const path = typeof window !== 'undefined' ? window.location.pathname : '';
  const isPublic = path.startsWith('/login') || path.startsWith('/homepage') || path.startsWith('/landing') || path.startsWith('/home');
  return isPublic ? <BlankSkeleton /> : <AppShellSkeleton />;
};

const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, loading } = useAuth();

  if (loading) {
    return <AppShellSkeleton />;
  }

  if (!user) {
    return <Navigate to="/login" replace />;
  }

  return <>{children}</>;
};

const AdminRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();

  if (user?.role !== 'admin') {
    return <Navigate to="/parcels" replace />;
  }

  return <>{children}</>;
};

const RoleBasedIndexRedirect: React.FC = () => {
  const { user } = useAuth();
  if (user?.role === 'admin') {
    return <Navigate to="/admin/dashboard" replace />;
  }
  return <Navigate to="/parcels" replace />;
};

export const App: React.FC = () => {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <DialogProvider>
          <RepositoryProvider>
            <AuthProvider>
              <DateFilterProvider>
                <BrowserRouter>
                <Suspense fallback={<RouteFallback />}>
                  <Routes>
                    <Route path="/homepage" element={<LandingScreen />} />
                    <Route path="/landing" element={<Navigate to="/homepage" replace />} />
                    <Route path="/home" element={<Navigate to="/homepage" replace />} />
                    <Route path="/login" element={<LoginScreen />} />

                    {/* Print page: no app frame around it */}
                    <Route path="/couriers/:id/sheet" element={<ProtectedRoute><LoadingSheetScreen /></ProtectedRoute>} />

                    <Route
                      path="/"
                      element={
                        <ProtectedRoute>
                          <Layout />
                        </ProtectedRoute>
                      }
                    >
                      {/* Index Route Redirects Based on Role */}
                      <Route index element={<RoleBasedIndexRedirect />} />

                      {/* Operational Screens */}
                      <Route path="parcels" element={<ParcelsScreen />} />
                      <Route path="repacking" element={<RepackingScreen />} />
                      <Route path="boxes" element={<Navigate to="/repacking" replace />} />
                      <Route path="couriers" element={<CouriersScreen />} />
                      <Route path="customers" element={<CustomersScreen />} />
                      <Route path="receive" element={<Navigate to="/parcels" replace />} />

                      {/* Admin Portal Screens */}
                      <Route
                        path="admin/dashboard"
                        element={
                          <AdminRoute>
                            <AdminDashboardScreen />
                          </AdminRoute>
                        }
                      />
                      <Route
                        path="admin/logs"
                        element={
                          <AdminRoute>
                            <AuditLogsScreen />
                          </AdminRoute>
                        }
                      />
                      <Route
                        path="admin/staff"
                        element={
                          <AdminRoute>
                            <StaffManagementScreen />
                          </AdminRoute>
                        }
                      />

                      {/* Aliases & Redirects */}
                      <Route path="dashboard" element={<Navigate to="/admin/dashboard" replace />} />
                      <Route path="logs" element={<Navigate to="/admin/logs" replace />} />
                      <Route path="staff" element={<Navigate to="/admin/staff" replace />} />
                    </Route>

                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                </Suspense>
                </BrowserRouter>
              </DateFilterProvider>
            </AuthProvider>
          </RepositoryProvider>
        </DialogProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
};

export default App;
