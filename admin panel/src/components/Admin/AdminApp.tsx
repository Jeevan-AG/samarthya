import React from 'react';
import { AdminDataProvider } from '../../context/AdminDataContext';
import { AdminAuthGate } from './AdminAuthGate';
import { AdminDashboard } from './AdminDashboard';
import { useAdminAuth } from '../../hooks/useAdminAuth';
import { safeExternalUrl } from '../../utils/sanitize';

const AdminAppInner: React.FC = () => {
  const auth = useAdminAuth();

  const handleBackToSite = () => {
    const rawUrl = import.meta.env.VITE_WEBSITE_URL || 'https://www.samarthyasjec.in';
    window.location.href = safeExternalUrl(rawUrl) || 'https://www.samarthyasjec.in';
  };

  const handleLogout = () => {
    void auth.logout();
  };

  if (auth.isLoading) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-[#03060d] text-cyan font-mono text-xs">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 rounded-full border-2 border-cyan border-t-transparent animate-spin" />
          <span>CHECKING SYSTEM CREDENTIALS...</span>
        </div>
      </div>
    );
  }

  // Never mount AdminDataProvider (which loads applications and admin data) until authenticated.
  if (!auth.isAuthenticated || !auth.currentUser) {
    return (
      <AdminAuthGate
        auth={auth}
        onAuthenticated={() => {
          auth.refreshAuth();
        }}
        onCancel={handleBackToSite}
      />
    );
  }

  return (
    <AdminDataProvider>
      <AdminDashboard
        currentUser={auth.currentUser}
        onBackToSite={handleBackToSite}
        onLogout={handleLogout}
      />
    </AdminDataProvider>
  );
};

export default function AdminApp() {
  return <AdminAppInner />;
}
