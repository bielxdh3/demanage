import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Spinner } from '@/components/ui/spinner';
import {
  isExpenseAutoDebitedThisMonth,
  isExpenseInvoicePaidThisMonth,
} from '@/lib/expense-schedule';
import { formatDayKeyBr } from '@/lib/schedule-labels';
import type { RecurringExpense } from '@/types/finance';

type PayDialogProps = {
  expense: RecurringExpense | null;
  now: Date;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
};

type PayVariant = 'invoice' | 'in_balance' | 'early' | 'already_paid';

function payVariant(expense: RecurringExpense | null, now: Date): PayVariant {
  if (expense?.isInvoice) {
    return isExpenseInvoicePaidThisMonth(expense, now)
      ? 'already_paid'
      : 'invoice';
  }
  if (expense?.frequency === 'mensal') {
    return isExpenseAutoDebitedThisMonth(expense, now)
      ? 'in_balance'
      : 'early';
  }
  return 'already_paid';
}

const PAY_COPY: Record<PayVariant, { title: string; action: string }> = {
  invoice: {
    title: 'Confirmar pagamento da fatura?',
    action: 'Confirmar pagamento',
  },
  in_balance: { title: 'Confirmar pagamento?', action: 'Confirmar pagamento' },
  early: { title: 'Pagar antecipadamente?', action: 'Pagar agora' },
  already_paid: { title: 'Pagamento já registrado', action: 'Entendi' },
};

export function ExpensePayDialog({
  expense,
  now,
  pending,
  onCancel,
  onConfirm,
}: PayDialogProps) {
  const variant = payVariant(expense, now);
  const copy = PAY_COPY[variant];

  return (
    <AlertDialog
      open={expense != null}
      onOpenChange={(open) => {
        if (!open && !pending) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>
            {variant === 'invoice' ? (
              <>
                Fatura fechada em{' '}
                {formatDayKeyBr(expense?.billingPeriodEnd) ??
                  'data indisponível'}. O valor sairá do caixa na confirmação.
              </>
            ) : variant === 'in_balance' || variant === 'early' ? (
              <>
                Ciclo deste mês de &quot;{expense?.name}&quot;.
              </>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancelar</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              void onConfirm();
            }}
          >
            {pending ? <Spinner data-icon='inline-start' /> : null}
            {copy.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function ExpenseDeleteDialog({
  expense,
  pending,
  onCancel,
  onConfirm,
}: {
  expense: RecurringExpense | null;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  return (
    <AlertDialog
      open={expense != null}
      onOpenChange={(open) => {
        if (!open && !pending) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Excluir despesa?</AlertDialogTitle>
          <AlertDialogDescription>
            A despesa &quot;{expense?.name}&quot; será removida permanentemente.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancelar</AlertDialogCancel>
          <AlertDialogAction
            variant='destructive'
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              void onConfirm();
            }}
          >
            {pending ? <Spinner data-icon='inline-start' /> : null}
            Excluir
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
