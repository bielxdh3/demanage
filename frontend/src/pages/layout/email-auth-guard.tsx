import type { ReactNode } from 'react';
import { Navigate } from 'react-router';

import { AuthLoading } from '@/components/auth/auth-card';
import { useAuthEmailStatus } from '@/lib/auth-email';

export function EmailAuthGuard({ children }: { children: ReactNode }) {
  const { emailAuthEnabled, settled } = useAuthEmailStatus();
  if (!settled) return <AuthLoading />;
  if (!emailAuthEnabled) return <Navigate to='/login' replace />;
  return children;
}
