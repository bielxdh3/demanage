import { useLocation } from 'react-router';

import { PageHeader } from '@/components/layout/page-header';
import { CardsSection } from '@/components/profile/cards-section';
import { ChangePasswordSection } from '@/components/profile/change-password-section';
import { DeleteAccountSection } from '@/components/profile/delete-account-section';
import { ProfileInfoForm } from '@/components/profile/profile-info-form';
import { ProfileSummary } from '@/components/profile/profile-summary';
import { RecoverySection } from '@/components/profile/recovery-section';
import { useCardsOverview } from '@/components/profile/use-cards-overview';
import { VirkiLinkSection } from '@/components/profile/virki-link-section';
import { virkiProfileMessage } from '@/lib/login-redirect';
import { ssoNameForLinkedProvider, useSsoStatus } from '@/lib/sso';
import { useAuthStore } from '@/stores/auth-store';

export function ProfilePage() {
  const location = useLocation();
  const user = useAuthStore((state) => state.user);
  const sso = useSsoStatus();
  // An older API omits `linkedProvider` and only knows Virki; `null` is an answer.
  const linkedProvider =
    user?.linkedProvider === undefined && user?.virkiLinked
      ? 'virki'
      : user?.linkedProvider;
  const ssoName = ssoNameForLinkedProvider(
    linkedProvider,
    sso.name,
    user?.linkedIdp,
  );
  const virkiMessage = sso.settled
    ? virkiProfileMessage(location.search, ssoName)
    : null;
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
    user?.linkedProvider,
    user?.linkedIdp,
  ].join('|');

  return (
    <div className='space-y-8'>
      <title>Perfil | deManage</title>
      <PageHeader title='Perfil' />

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

      {user?.hasLocalPassword ? <ChangePasswordSection /> : null}

      <RecoverySection
        hasLocalPassword={Boolean(user?.hasLocalPassword)}
        hasRecoveryCode={Boolean(user?.hasRecoveryCode)}
      />

      {virkiMessage ? (
        <p
          role={virkiMessage.failed ? 'alert' : 'status'}
          className={`text-sm ${virkiMessage.failed ? 'text-destructive' : 'text-emerald-400'}`}
        >
          {virkiMessage.text}
        </p>
      ) : null}
      <VirkiLinkSection
        linkedProvider={linkedProvider}
        linkedIdp={user?.linkedIdp}
      />

      <DeleteAccountSection />
    </div>
  );
}
