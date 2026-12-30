import { createBrowserRouter } from 'react-router';

import { CurrenciesPage } from '@/pages/currencies-page';
import { DashboardPage } from '@/pages/dashboard-page';
import { EmailPasswordResetPage } from '@/pages/email-password-reset-page';
import { EmailPasswordResetRequestPage } from '@/pages/email-password-reset-request-page';
import { ExpensesPage } from '@/pages/expenses-page';
import { IncomePage } from '@/pages/income-page';
import { IntegrationsPage } from '@/pages/integrations-page';
import { AppLayout } from '@/pages/layout/app-layout';
import { AuthGuard } from '@/pages/layout/auth-guard';
import { EmailAuthGuard } from '@/pages/layout/email-auth-guard';
import { LoginPage } from '@/pages/login-page';
import { OAuthConsentPage } from '@/pages/oauth-consent-page';
import { PatrimonyPage } from '@/pages/patrimony-page';
import { PiggyPage } from '@/pages/piggy-page';
import { ProfilePage } from '@/pages/profile-page';
import { RecoverPasswordPage } from '@/pages/recover-password-page';
import { RegisterPage } from '@/pages/register-page';
import { ResendEmailVerificationPage } from '@/pages/resend-email-verification-page';
import { VerifyEmailPage } from '@/pages/verify-email-page';

export const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  { path: '/register', element: <RegisterPage /> },
  { path: '/recuperar-senha', element: <RecoverPasswordPage /> },
  {
    path: '/esqueci-senha',
    element: (
      <EmailAuthGuard>
        <EmailPasswordResetRequestPage />
      </EmailAuthGuard>
    ),
  },
  {
    path: '/redefinir-senha',
    element: (
      <EmailAuthGuard>
        <EmailPasswordResetPage />
      </EmailAuthGuard>
    ),
  },
  {
    path: '/confirmar-email',
    element: (
      <EmailAuthGuard>
        <VerifyEmailPage />
      </EmailAuthGuard>
    ),
  },
  {
    path: '/reenviar-confirmacao',
    element: (
      <EmailAuthGuard>
        <ResendEmailVerificationPage />
      </EmailAuthGuard>
    ),
  },
  {
    element: <AuthGuard />,
    children: [
      { path: '/oauth/consent', element: <OAuthConsentPage /> },
      {
        path: '/',
        element: <AppLayout />,
        children: [
          { index: true, element: <DashboardPage /> },
          { path: 'perfil', element: <ProfilePage /> },
          { path: 'integracoes', element: <IntegrationsPage /> },
          { path: 'despesas', element: <ExpensesPage /> },
          { path: 'cofrinho', element: <PiggyPage /> },
          { path: 'entradas', element: <IncomePage /> },
          { path: 'moedas', element: <CurrenciesPage /> },
          { path: 'patrimonio', element: <PatrimonyPage /> },
        ],
      },
    ],
  },
]);
