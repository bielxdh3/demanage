import { PageHero } from '@/components/layout/page-hero';
import { SummaryTiles } from '@/components/shared/schedule-form/list-parts';

export function IncomeSummaryHero({
  count,
  total,
  filteredTotal,
}: {
  count: number;
  total: number;
  filteredTotal: number;
}) {
  return (
    <PageHero title={`${count} entrada${count === 1 ? '' : 's'}`}>
      <SummaryTiles
        total={total}
        filteredTotal={filteredTotal}
        totalClassName='text-neon-green'
      />
    </PageHero>
  );
}
