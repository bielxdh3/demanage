import type { ReactNode } from 'react';

import { AuthShell } from '@/components/layout/auth-shell';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';

type AuthCardProps = {
  title: string;
  footer?: ReactNode;
  children: ReactNode;
};

/** Shell comum das telas de autenticação: marca + cartão com título. */
export function AuthCard({ title, footer, children }: AuthCardProps) {
  return (
    <AuthShell>
      <img src='/favicon.svg' alt='deManage' className='mx-auto mb-8 size-16' />

      <Card className='w-full bg-card/55 backdrop-blur-xl' size='sm'>
        <CardHeader>
          <CardTitle>{title}</CardTitle>
        </CardHeader>
        <CardContent>{children}</CardContent>
        {footer ? <CardFooter>{footer}</CardFooter> : null}
      </Card>
    </AuthShell>
  );
}

export function AuthLoading() {
  return (
    <div className='flex min-h-screen items-center justify-center bg-background'>
      <Spinner className='size-6' />
    </div>
  );
}
