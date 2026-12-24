import { useLocation } from 'react-router';

import { PageHeader } from '@/components/layout/page-header';
import { CardsSection } from '@/components/profile/cards-section';
import { DeleteAccountSection } from '@/components/profile/delete-account-section';
import { ProfileInfoForm } from '@/components/profile/profile-info-form';
import { ProfileSummary } from '@/components/profile/profile-summary';
import { RecoverySection } from '@/components/profile/recovery-section';
import { useCardsOverview } from '@/components/profile/use-cards-overview';
import { VirkiLinkSection } from '@/components/profile/virki-link-section';
import { useAuthStore } from '@/stores/auth-store';

export function ProfilePage() {
  const location = useLocation();
  const user = useAuthStore((state) => state.user);
  const { cards, totalLimit, totalCommitted, isLoading, isError } =
    useCardsOverview();

  // Remount the info form whenever the saved profile changes, so its fields
  // restart from the stored values.
  const profileKey = [
    user?.id,
    user?.name,
    user?.salary,
    user?.salaryReceiveDay,
    user?.notes,
    user?.virkiLinked,
  ].join('|');

  return (
    <div className='space-y-8'>
      <title>Perfil | deManage</title>
      <PageHeader
        title='Perfil'
        description='Salário, cartões e informações úteis para o mês.'
      />

      <ProfileSummary
        user={user}
        cardCount={cards.length}
        totalLimit={totalLimit}
        totalCommitted={totalCommitted}
      />

      <div className='grid gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]'>
        <ProfileInfoForm key={profileKey} user={user} />
        <CardsSection cards={cards} isLoading={isLoading} isError={isError} />
      </div>

      <RecoverySection
        hasLocalPassword={Boolean(user?.hasLocalPassword)}
        hasRecoveryCode={Boolean(user?.hasRecoveryCode)}
      />

      {new URLSearchParams(location.search).get('virki') === 'vinculada' ? (
        <p role='status' className='text-sm text-emerald-400'>
          Conta Virki vinculada com sucesso.
        </p>
      ) : null}
      {new URLSearchParams(location.search).get('virki') === 'erro' ? (
        <p role='alert' className='text-sm text-destructive'>
          Não foi possível concluir o vínculo com Virki. Tente novamente.
        </p>
      ) : null}
      <VirkiLinkSection linked={Boolean(user?.virkiLinked)} />

      <DeleteAccountSection />
    </div>
  );
}
