import type { ReactNode } from 'react';

import { AuthShell } from '@/components/layout/auth-shell';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Spinner } from '@/components/ui/spinner';

type AuthCardProps = {
  brandTitle?: string;
  brandSubtitle?: string;
  title: string;
  description?: string;
  footer?: ReactNode;
  children: ReactNode;
};

/** Shell comum das telas de autenticação: marca + cartão com título. */
export function AuthCard({
  brandTitle,
  brandSubtitle,
  title,
  description,
  footer,
  children,
}: AuthCardProps) {
  return (
    <AuthShell>
      <div className='mb-8 flex flex-col items-center gap-3 text-center'>
        <img
          src='/favicon.svg'
          alt='deManage'
          className='size-16'
        />
        {brandTitle || brandSubtitle ? (
          <div>
            {brandTitle ? (
              <p className='text-2xl font-semibold tracking-tight'>
                {brandTitle}
              </p>
            ) : null}
            {brandSubtitle ? (
              <p className='mt-1 text-sm text-muted-foreground'>
                {brandSubtitle}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      <Card
        className='w-full border-white/10 bg-card/55 backdrop-blur-xl'
        size='sm'
      >
        <CardHeader>
          <CardTitle>{title}</CardTitle>
          {description ? <CardDescription>{description}</CardDescription> : null}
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
