import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

type SectionPanelProps = {
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
};

export function SectionPanel({
  title,
  actions,
  children,
  className,
}: SectionPanelProps) {
  return (
    <section
      className={cn(
        'rounded-2xl border border-border bg-card/30 p-4 sm:p-5',
        className,
      )}
    >
      {title || actions ? (
        <div className='mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between'>
          <div>
            {title ? (
              <h2 className='text-base font-medium tracking-tight'>{title}</h2>
            ) : null}
          </div>
          {actions ? <div className='shrink-0'>{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}
