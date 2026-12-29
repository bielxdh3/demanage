import type { ReactNode } from 'react';

type AuthShellProps = {
  children: ReactNode;
};

export function AuthShell({ children }: AuthShellProps) {
  return (
    <div className='flex min-h-screen items-center justify-center bg-background px-4 py-10'>
      <div className='w-full max-w-md'>{children}</div>
    </div>
  );
}
