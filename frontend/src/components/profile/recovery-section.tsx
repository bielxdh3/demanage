import { useState } from 'react';
import { KeyRound } from 'lucide-react';
import { toast } from 'sonner';

import { RecoveryCodePanel } from '@/components/auth/recovery-code-panel';
import { TrustedDeviceSection } from '@/components/profile/trusted-device-section';
import { VirkiReauthButton } from '@/components/profile/virki-reauth-button';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { getApiErrorMessage } from '@/lib/api-error';
import { ssoNameForLinkedProvider, useSsoStatus } from '@/lib/sso';
import { useAuthStore } from '@/stores/auth-store';

type RecoverySectionProps = {
  hasLocalPassword: boolean;
  hasRecoveryCode: boolean;
};

export function RecoverySection({
  hasLocalPassword,
  hasRecoveryCode,
}: RecoverySectionProps) {
  const generateRecoveryCode = useAuthStore(
    (state) => state.generateRecoveryCode,
  );
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [generating, setGenerating] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const linkedProvider = useAuthStore((state) => state.user?.linkedProvider);
  const linkedIdp = useAuthStore((state) => state.user?.linkedIdp);
  const { name: configuredName } = useSsoStatus();
  const ssoName = ssoNameForLinkedProvider(
    linkedProvider,
    configuredName,
    linkedIdp,
  );

  function closeDialog() {
    setDialogOpen(false);
    setCurrentPassword('');
  }

  async function handleGenerate(event: React.FormEvent) {
    event.preventDefault();
    setGenerating(true);

    try {
      const code = await generateRecoveryCode(
        hasLocalPassword ? currentPassword : undefined,
      );
      setRecoveryCode(code);
      closeDialog();
      toast.success(
        hasRecoveryCode
          ? 'Novo código gerado. O anterior foi invalidado.'
          : 'Código de recuperação gerado.',
      );
    } catch (err) {
      toast.error(getApiErrorMessage(err, 'Não foi possível gerar o código'));
    } finally {
      setGenerating(false);
    }
  }

  return (
    <>
      <section className='space-y-4 rounded-2xl border border-border bg-card/20 p-4 sm:p-6'>
        <div className='flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between'>
          <div className='flex gap-3'>
            <div className='flex size-10 shrink-0 items-center justify-center rounded-xl bg-neon-green/10'>
              <KeyRound className='size-5 text-neon-green' />
            </div>
            <div>
              <h2 className='text-lg font-medium'>Recuperação de senha</h2>
              <p className='text-sm text-muted-foreground'>
                {hasRecoveryCode
                  ? hasLocalPassword
                    ? 'Você já possui um código offline. Gere outro apenas se perdeu o atual.'
                    : 'Guarde o código. Saia da sessão e, na tela de login, escolha Esqueci minha senha para definir sua primeira senha local.'
                  : hasLocalPassword
                    ? 'Gere um código offline para recuperar sua conta sem e-mail ou SMS.'
                    : 'Gere e guarde um código. Depois, saia da sessão e, na tela de login, escolha Esqueci minha senha para definir sua primeira senha local.'}
              </p>
            </div>
          </div>

          <Button
            type='button'
            variant='secondary'
            className='rounded-lg'
            disabled={generating}
            onClick={() => {
              setCurrentPassword('');
              setDialogOpen(true);
            }}
          >
            {generating ? <Spinner data-icon='inline-start' /> : null}
            {hasRecoveryCode ? 'Gerar novo código' : 'Gerar código'}
          </Button>
        </div>

        {recoveryCode ? (
          <RecoveryCodePanel recoveryCode={recoveryCode} compact />
        ) : null}
      </section>

      <TrustedDeviceSection />
      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => (open ? setDialogOpen(true) : closeDialog())}
      >
        <DialogContent className='rounded-xl sm:max-w-sm'>
          <DialogHeader>
            <DialogTitle>
              {hasLocalPassword
                ? 'Confirme sua senha'
                : 'Gerar código de recuperação'}
            </DialogTitle>
            <DialogDescription>
              {hasLocalPassword
                ? 'Digite sua senha atual para gerar um novo código de recuperação.'
                : `Exige uma entrada com o ${ssoName} feita há menos de 10 minutos. Se precisar, entre de novo e repita a ação.`}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleGenerate} className='space-y-4'>
            {hasLocalPassword ? (
              <div className='space-y-2'>
                <Label htmlFor='recovery-current-password'>Senha atual</Label>
                <Input
                  id='recovery-current-password'
                  type='password'
                  autoComplete='current-password'
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  required
                />
              </div>
            ) : (
              <VirkiReauthButton />
            )}
            <DialogFooter>
              <Button
                type='button'
                variant='outline'
                onClick={closeDialog}
                disabled={generating}
              >
                Cancelar
              </Button>
              <Button
                type='submit'
                disabled={generating || (hasLocalPassword && !currentPassword)}
              >
                {generating ? <Spinner data-icon='inline-start' /> : null}
                Gerar código
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
