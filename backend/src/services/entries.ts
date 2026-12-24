import type {
  CustomTag,
  Entry,
  EntryFrequency,
  EntryReceipt,
  EntryType,
  Prisma,
} from '@/generated/prisma/client';
import { badRequest, conflict, notFound } from '@/http/errors';
import {
  parseAmount,
  parseMonthKey,
  parseOptionalId,
  parseRequiredText,
} from '@/http/parsers';
import { parseOptionalNote, parsePatchNote } from '@/http/request';
import {
  dayKeyInSaoPaulo,
  dayKeyOfDate,
  dayKeyToDate,
  monthKey,
  parseDayKey,
  todayKeyInSaoPaulo,
} from '@/lib/civil-date';
import { prisma } from '@/lib/prisma';
import { isStatementImportKey, statementImportKeyFromNotes } from '@/lib/statement-import-key';
import { withUserWriteLockTransaction } from '@/lib/user-write-transaction';
import { isValidEntryType, isValidFrequency } from '@/lib/validate';

import { customTagSelect, resolveCustomTagId } from './custom-tags';
import { monthBounds } from './months';
import { resolveSchedule, type ScheduleBody } from './schedule';

const SALARY_PROFILE_MESSAGE = 'O salário é gerenciado pela aba Perfil';
const SALARY_CREATE_MESSAGE = 'O salário é cadastrado pela aba Perfil';
const CUSTOM_TAG_TYPE_MESSAGE = 'Tipos personalizados devem usar type=outro';
const NOT_FOUND_MESSAGE = 'Entrada não encontrada';
const CONFLICT_MESSAGE =
  'Entrada alterada por outra operação; atualize e tente novamente';

export const entryInclude = {
  customTag: { select: customTagSelect },
  salaryHolds: { orderBy: { month: 'asc' as const } },
  salaryVersions: { orderBy: { month: 'asc' as const } },
  receipts: {
    orderBy: [{ receivedAt: 'asc' as const }, { createdAt: 'asc' as const }],
  },
} satisfies Prisma.EntryInclude;

type EntryRow = Entry & {
  customTag?: Pick<CustomTag, 'id' | 'name' | 'color'> | null;
  receipts?: EntryReceipt[];
  salaryHolds?: { month: string }[];
  salaryVersions?: {
    month: string;
    amount: Prisma.Decimal;
    receiveDay: number;
  }[];
};

type EntryCreateClient = Pick<
  Prisma.TransactionClient,
  'customTag' | 'entry' | 'entryReceipt' | 'expense' | 'expensePayment'
>;

/** Resposta única de entradas: valores monetários sempre como número. */
export function serializeEntry(entry: EntryRow) {
  const serializedEntry = { ...entry };
  Reflect.deleteProperty(serializedEntry, 'statementImportKey');
  Reflect.deleteProperty(serializedEntry, 'providerImportKey');
  Reflect.deleteProperty(serializedEntry, 'providerFingerprint');
  return {
    ...serializedEntry,
    amount: Number(entry.amount),
    ...(entry.salaryVersions
      ? {
          salaryVersions: entry.salaryVersions.map((version) => ({
            ...version,
            amount: Number(version.amount),
          })),
        }
      : {}),
    ...(entry.receipts
      ? {
          receipts: entry.receipts.map((receipt) => ({
            ...receipt,
            amount: Number(receipt.amount),
          })),
        }
      : {}),
  };
}

// ---------------------------------------------------------------- parsing

export type CreateEntryInput = {
  /** Set only by the server-side Open Finance import, never parsed from a request. */
  provider?: { providerImportKey: string; providerFingerprint: string };
  name: string;
  notes: string | null;
  statementImportKey: string | null;
  amount: number;
  type: EntryType;
  frequency: EntryFrequency;
  customTagId: string | null;
  schedule: ScheduleBody;
};

export type UpdateEntryInput = {
  name?: string;
  notes?: string | null;
  amount?: number;
  type?: EntryType;
  frequency?: EntryFrequency;
  customTagId?: string | null;
  schedule: ScheduleBody;
};

function scheduleBodyOf(body: Record<string, unknown>): ScheduleBody {
  return {
    day: body.receiveDay,
    startsAt: body.startsAt,
    endsAt: body.endsAt,
    date: body.date,
  };
}

function parseTagId(value: unknown) {
  return parseOptionalId(value, 'Tipo personalizado inválido');
}

function validateNoteLength(value: unknown) {
  if (typeof value === 'string' && value.trim().length > 500) {
    throw badRequest('Descrição deve ter no máximo 500 caracteres');
  }
}

export function parseCreateEntry(
  body: Record<string, unknown>,
): CreateEntryInput {
  const { name, amount, type, frequency } = body;
  validateNoteLength(body.notes);
  const notes = parseOptionalNote(body.notes);
  const importKey = body.statementImportKey;
  if (importKey !== undefined && importKey !== null && !isStatementImportKey(importKey)) {
    throw badRequest('Referência de importação inválida');
  }

  const trimmedName = parseRequiredText(
    name,
    100,
    'Campos obrigatórios: name, amount, type, frequency',
  );
  if (amount == null || !type || !frequency) {
    throw badRequest('Campos obrigatórios: name, amount, type, frequency');
  }

  const parsedAmount = parseAmount(amount);
  if (!isValidEntryType(type)) throw badRequest('Tipo inválido');
  if (type === 'salario') throw badRequest(SALARY_CREATE_MESSAGE);
  if (!isValidFrequency(frequency)) throw badRequest('Frequência inválida');

  return {
    name: trimmedName,
    notes,
    statementImportKey: typeof importKey === 'string'
      ? importKey
      : statementImportKeyFromNotes(notes),
    amount: parsedAmount,
    type: type as EntryType,
    frequency: frequency as EntryFrequency,
    customTagId: parseTagId(body.customTagId) ?? null,
    schedule: scheduleBodyOf(body),
  };
}

export function parseUpdateEntry(
  body: Record<string, unknown>,
): UpdateEntryInput {
  const { name, amount, type, frequency } = body;
  validateNoteLength(body.notes);

  if (type !== undefined && !isValidEntryType(type)) {
    throw badRequest('Tipo inválido');
  }
  if (type === 'salario') throw badRequest(SALARY_CREATE_MESSAGE);
  if (frequency !== undefined && !isValidFrequency(frequency)) {
    throw badRequest('Frequência inválida');
  }

  return {
    name:
      name === undefined
        ? undefined
        : parseRequiredText(name, 100, 'Nome inválido'),
    notes: parsePatchNote(body.notes),
    amount: amount === undefined ? undefined : parseAmount(amount),
    type: type as EntryType | undefined,
    frequency: frequency as EntryFrequency | undefined,
    customTagId: parseTagId(body.customTagId),
    schedule: scheduleBodyOf(body),
  };
}

export type ReceiptState = 'automatic' | 'received' | 'waiting';

export function parseReceiptStateBody(body: Record<string, unknown>): {
  month: string;
  state: ReceiptState;
  receivedOn?: string;
  expectedUpdatedAt?: string;
  statementImportKey?: string;
  expectedAmountCents?: number;
} {
  const month = parseMonthKey(body.month);
  const state = body.state;
  if (
    !month ||
    (state !== 'automatic' && state !== 'received' && state !== 'waiting')
  ) {
    throw badRequest('Estado de recebimento inválido');
  }
  const receivedOn = body.receivedOn;
  const expectedUpdatedAt = body.expectedUpdatedAt;
  const statementImportKey = body.statementImportKey;
  const expectedAmountCents = body.expectedAmountCents;
  if (
    statementImportKey !== undefined &&
    statementImportKey !== null &&
    (state !== 'received' || !isStatementImportKey(statementImportKey))
  ) {
    throw badRequest('Referência de importação inválida');
  }
  if (
    statementImportKey &&
    (typeof expectedAmountCents !== 'number' ||
      !Number.isSafeInteger(expectedAmountCents) ||
      expectedAmountCents <= 0)
  ) {
    throw badRequest('Valor revisado em centavos inválido');
  }
  if (receivedOn !== undefined) {
    if (
      state !== 'received' ||
      typeof receivedOn !== 'string' ||
      !parseDayKey(receivedOn) ||
      monthKey(receivedOn) !== month ||
      receivedOn > todayKeyInSaoPaulo()
    ) {
      throw badRequest('Data efetiva do recebimento inválida');
    }
  }
  if (expectedUpdatedAt !== undefined) {
    if (
      typeof expectedUpdatedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(
        expectedUpdatedAt,
      ) ||
      Number.isNaN(Date.parse(expectedUpdatedAt)) ||
      new Date(expectedUpdatedAt).toISOString() !== expectedUpdatedAt
    ) {
      throw badRequest('Versão de entrada inválida');
    }
  }
  return {
    month,
    state,
    ...(receivedOn !== undefined ? { receivedOn } : {}),
    ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    ...(typeof statementImportKey === 'string' ? { statementImportKey } : {}),
    ...(typeof expectedAmountCents === 'number' ? { expectedAmountCents } : {}),
  };
}

// -------------------------------------------------------------- operations

export function listEntries(userId: string) {
  return prisma.entry.findMany({
    where: { userId, archivedAt: null, systemOrigin: 'manual' },
    include: entryInclude,
    orderBy: { createdAt: 'desc' },
  });
}

export async function createEntry(
  userId: string,
  input: CreateEntryInput,
  /** Caller's transaction, already holding the user write lock. */
  transaction?: Prisma.TransactionClient,
) {
  const schedule = resolveSchedule({
    kind: 'income',
    frequency: input.frequency,
    body: input.schedule,
  });
  const create = async (db: EntryCreateClient) => {
    if (input.statementImportKey) {
      const [existingEntry, existingExpense, existingPayment, existingReceipt] = await Promise.all([
        db.entry.findFirst({
          where: { userId, statementImportKey: input.statementImportKey },
          include: entryInclude,
        }),
        db.expense.findFirst({
          where: { userId, statementImportKey: input.statementImportKey },
          select: { id: true },
        }),
        db.expensePayment.findFirst({
          where: {
            statementImportKey: input.statementImportKey,
            expense: { is: { userId } },
          },
          select: { expenseId: true, month: true },
        }),
        db.entryReceipt.findFirst({
          where: {
            statementImportKey: input.statementImportKey,
            entry: { is: { userId } },
          },
          select: { entryId: true, month: true },
        }),
      ]);
      if (existingEntry) {
        if (existingEntry.archivedAt) {
          throw conflict('A referência do arquivo já pertence a uma entrada arquivada');
        }
        return existingEntry;
      }
      if (existingExpense) {
        throw conflict('A referência do arquivo já pertence a uma despesa');
      }
      if (existingPayment || existingReceipt) {
        throw conflict('A referência do arquivo já está vinculada a outro movimento');
      }
    }

    const customTagId = await resolveCustomTagId(db, {
      userId,
      scope: 'income',
      customTagId: input.customTagId,
    });
    if (customTagId && input.type !== 'outro') {
      throw badRequest(CUSTOM_TAG_TYPE_MESSAGE);
    }

    return db.entry.create({
      data: {
        userId,
        name: input.name,
        notes: input.notes,
        statementImportKey: input.statementImportKey,
        ...input.provider,
        amount: input.amount,
        type: input.type,
        frequency: input.frequency,
        date: schedule.date ?? null,
        receiveDay: schedule.day ?? null,
        startsAt: schedule.startsAt ?? null,
        endsAt: schedule.endsAt ?? null,
        customTagId,
      },
      include: entryInclude,
    });
  };

  const { provider } = input;
  if (provider) {
    // A posted bank credit confirmed by the user is money already received.
    const receive = async (tx: Prisma.TransactionClient) => {
      const entry = await create(tx);
      const receivedOn = dayKeyOfDate(entry.date!);
      const month = receivedOn.slice(0, 7);
      const receivedAt = dayKeyToDate(receivedOn, 'noon');
      await tx.entryReceipt.upsert({
        where: { entryId_month: { entryId: entry.id, month } },
        update: {},
        create: { entryId: entry.id, month, amount: entry.amount, receivedAt },
      });
      return tx.entry.update({
        where: { id: entry.id },
        data: { receivedForMonth: month, receivedAt },
        include: entryInclude,
      });
    };
    return transaction
      ? receive(transaction)
      : withUserWriteLockTransaction(userId, receive);
  }
  if (transaction) return create(transaction);
  return input.statementImportKey
    ? withUserWriteLockTransaction(userId, create)
    : create(prisma);
}

/** A recorded one-off receipt cannot be turned into a second recurring obligation. */
export function assertEntryFrequencyTransition(
  previous: EntryFrequency,
  next: EntryFrequency,
  hasRecordedReceipt: boolean,
) {
  if (previous === 'unica' && next !== 'unica' && hasRecordedReceipt) {
    throw conflict(
      'Entrada avulsa com recebimento registrado não pode virar recorrente; crie uma nova entrada',
    );
  }
}

export async function updateEntry(
  userId: string,
  id: string,
  input: UpdateEntryInput,
) {
  return withUserWriteLockTransaction(userId, async (tx) => {
    const existing = await tx.entry.findFirst({ where: { id, userId } });
    if (!existing) throw notFound(NOT_FOUND_MESSAGE);
    if (existing.type === 'salario') throw badRequest(SALARY_PROFILE_MESSAGE);
    if (existing.archivedAt) throw notFound(NOT_FOUND_MESSAGE);
    if (existing.systemOrigin !== 'manual') {
      throw badRequest(
        'Movimentações de cofrinho ou ativos não podem ser editadas aqui',
      );
    }

    const resolvedTagId =
      input.customTagId === undefined
        ? undefined
        : await resolveCustomTagId(tx, {
            userId,
            scope: 'income',
            customTagId: input.customTagId,
          });

    const nextType = input.type ?? existing.type;
    const nextFrequency = input.frequency ?? existing.frequency;
    if (existing.frequency === 'unica' && nextFrequency !== 'unica') {
      const receipt = await tx.entryReceipt.findFirst({
        where: { entryId: id },
        select: { id: true },
      });
      assertEntryFrequencyTransition(
        existing.frequency,
        nextFrequency,
        receipt !== null,
      );
    }
    const nextCustomTagId =
      resolvedTagId !== undefined ? resolvedTagId : existing.customTagId;
    if (nextCustomTagId && nextType !== 'outro') {
      throw badRequest(CUSTOM_TAG_TYPE_MESSAGE);
    }

    const schedule = resolveSchedule({
      kind: 'income',
      frequency: nextFrequency,
      body: input.schedule,
      existing: {
        day: existing.receiveDay,
        startsAt: existing.startsAt,
        endsAt: existing.endsAt,
        date: existing.date,
      },
    });

    // updatedAt como guarda otimista contra escritores fora do lock do usuário.
    const { count } = await tx.entry.updateMany({
      where: { id, userId, updatedAt: existing.updatedAt },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.amount !== undefined ? { amount: input.amount } : {}),
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.frequency !== undefined
          ? { frequency: input.frequency }
          : {}),
        ...(schedule.date !== undefined ? { date: schedule.date } : {}),
        ...(schedule.day !== undefined ? { receiveDay: schedule.day } : {}),
        ...(schedule.startsAt !== undefined
          ? { startsAt: schedule.startsAt }
          : {}),
        ...(schedule.endsAt !== undefined ? { endsAt: schedule.endsAt } : {}),
        ...(resolvedTagId !== undefined ? { customTagId: resolvedTagId } : {}),
      },
    });
    if (count === 0) throw conflict(CONFLICT_MESSAGE);

    return tx.entry.findUniqueOrThrow({ where: { id }, include: entryInclude });
  });
}

export async function archiveEntry(userId: string, id: string) {
  await withUserWriteLockTransaction(userId, async (tx) => {
    const existing = await tx.entry.findFirst({
      where: { id, userId, archivedAt: null },
    });
    if (!existing) throw notFound(NOT_FOUND_MESSAGE);
    if (existing.systemOrigin !== 'manual') {
      throw badRequest(
        'Movimentações de cofrinho ou ativos não podem ser excluídas aqui',
      );
    }
    if (existing.type === 'salario') throw badRequest(SALARY_PROFILE_MESSAGE);

    await tx.entry.update({ where: { id }, data: { archivedAt: new Date() } });
  });
}

export async function setReceiptState(
  userId: string,
  id: string,
  month: string,
  state: ReceiptState,
  options: {
    receivedOn?: string;
    expectedUpdatedAt?: string;
    statementImportKey?: string;
    expectedAmountCents?: number;
  } = {},
) {
  return withUserWriteLockTransaction(userId, async (tx) => {
    const existing = await tx.entry.findFirst({
      where: { id, userId, archivedAt: null, systemOrigin: 'manual' },
    });
    if (!existing) throw notFound(NOT_FOUND_MESSAGE);

    const isMonthlySalary =
      existing.type === 'salario' && existing.frequency === 'mensal';
    const isOneTimeIncome = existing.frequency === 'unica';
    if (!isMonthlySalary && !isOneTimeIncome) {
      throw badRequest(
        'Confirmação manual é permitida apenas para salário mensal ou entrada avulsa',
      );
    }
    if (isOneTimeIncome && state === 'automatic') {
      throw badRequest(
        'Entrada avulsa exige confirmação explícita de recebimento',
      );
    }

    const statementImportKey = options.statementImportKey;
    if (
      statementImportKey &&
      (state !== 'received' || !isStatementImportKey(statementImportKey))
    ) {
      throw badRequest('Referência de importação inválida');
    }
    if (
      statementImportKey &&
      (!Number.isSafeInteger(options.expectedAmountCents) ||
        !options.expectedAmountCents ||
        options.expectedAmountCents <= 0)
    ) {
      throw badRequest('Valor revisado em centavos inválido');
    }

    let oneOffReceipt: EntryReceipt | null = null;
    if (isOneTimeIncome) {
      if (
        !options.expectedUpdatedAt ||
        Number.isNaN(Date.parse(options.expectedUpdatedAt))
      ) {
        throw badRequest(
          'Atualize as entradas antes de confirmar o recebimento',
        );
      }
      if (
        state === 'received' &&
        (!options.receivedOn ||
          !parseDayKey(options.receivedOn) ||
          monthKey(options.receivedOn) !== month ||
          options.receivedOn > todayKeyInSaoPaulo())
      ) {
        throw badRequest('Informe a data efetiva do recebimento');
      }
      if (state !== 'received' && options.receivedOn !== undefined) {
        throw badRequest('Data efetiva não é permitida nesta operação');
      }
      oneOffReceipt = await tx.entryReceipt.findFirst({
        where: { entryId: id },
      });
    } else if (
      options.receivedOn !== undefined ||
      options.expectedUpdatedAt !== undefined
    ) {
      throw badRequest(
        'Data e versão explícitas são reservadas às entradas avulsas',
      );
    }

    const receiptForMonth = statementImportKey
      ? await tx.entryReceipt.findUnique({
          where: { entryId_month: { entryId: id, month } },
        })
      : null;
    if (statementImportKey) {
      if (receiptForMonth?.statementImportKey === statementImportKey) {
        if (
          Math.round(Number(receiptForMonth.amount) * 100) !==
          options.expectedAmountCents
        ) {
          throw conflict(
            'O valor do recebimento mudou desde a revisão do extrato. Atualize as entradas e tente novamente',
          );
        }
        if (
          isOneTimeIncome &&
          dayKeyInSaoPaulo(receiptForMonth.receivedAt) !== options.receivedOn
        ) {
          throw conflict('A referência do arquivo já está vinculada a outro recebimento');
        }
        return tx.entry.findFirstOrThrow({
          where: { id, userId, archivedAt: null, systemOrigin: 'manual' },
          include: entryInclude,
        });
      }
      if (receiptForMonth?.statementImportKey) {
        throw conflict('Esse recebimento já está vinculado a outra referência do arquivo');
      }

      const [existingEntry, existingExpense, existingPayment, existingReceipt] = await Promise.all([
        tx.entry.findFirst({
          where: { userId, statementImportKey },
          select: { id: true },
        }),
        tx.expense.findFirst({
          where: { userId, statementImportKey },
          select: { id: true },
        }),
        tx.expensePayment.findFirst({
          where: { statementImportKey, expense: { is: { userId } } },
          select: { expenseId: true, month: true },
        }),
        tx.entryReceipt.findFirst({
          where: { statementImportKey, entry: { is: { userId } } },
          select: { entryId: true, month: true },
        }),
      ]);
      if (
        (existingEntry && existingEntry.id !== id) ||
        existingExpense ||
        existingPayment ||
        existingReceipt
      ) {
        throw conflict('A referência do arquivo já pertence a outro movimento');
      }
    }

    if (isOneTimeIncome) {
      if (existing.updatedAt.toISOString() !== options.expectedUpdatedAt) {
        // A retried confirmation is safe only when it already has the exact
        // recorded effect. A stale request cannot recreate an undone receipt.
        if (
          state === 'received' &&
          oneOffReceipt?.month === month &&
          dayKeyInSaoPaulo(oneOffReceipt.receivedAt) === options.receivedOn &&
          (!statementImportKey || oneOffReceipt.statementImportKey === statementImportKey)
        ) {
          return tx.entry.findFirstOrThrow({
            where: { id, userId, archivedAt: null, systemOrigin: 'manual' },
            include: entryInclude,
          });
        }
        if (state === 'waiting' && !oneOffReceipt) {
          return tx.entry.findFirstOrThrow({
            where: { id, userId, archivedAt: null, systemOrigin: 'manual' },
            include: entryInclude,
          });
        }
        throw conflict(CONFLICT_MESSAGE);
      }
      if (
        oneOffReceipt &&
        (oneOffReceipt.month !== month ||
          (state === 'received' &&
            dayKeyInSaoPaulo(oneOffReceipt.receivedAt) !== options.receivedOn))
      ) {
        throw conflict('Essa entrada avulsa já tem um recebimento registrado');
      }
    }

    if (isMonthlySalary) {
      const bounds = monthBounds(month);
      if (existing.startsAt && existing.startsAt > bounds.end) {
        throw badRequest('Esse salário ainda não começou no mês selecionado');
      }
      if (existing.endsAt && existing.endsAt < bounds.start) {
        throw badRequest('Esse salário já terminou antes do mês selecionado');
      }
    }

    const salaryVersion = isMonthlySalary
      ? await tx.salaryVersion.findFirst({
          where: { entryId: id, month: { lte: month } },
          orderBy: { month: 'desc' },
        })
      : null;
    if (isMonthlySalary && !salaryVersion) {
      throw badRequest('Não há salário registrado nessa competência');
    }
    if (
      isMonthlySalary &&
      salaryVersion &&
      Number(salaryVersion.amount) === 0 &&
      state === 'received'
    ) {
      throw badRequest('Não há salário previsto nessa competência');
    }
    if (statementImportKey) {
      const effectiveAmount = receiptForMonth?.amount ??
        (isMonthlySalary && salaryVersion ? salaryVersion.amount : existing.amount);
      if (
        Math.round(Number(effectiveAmount) * 100) !==
        options.expectedAmountCents
      ) {
        throw conflict(
          'O valor do recebimento mudou desde a revisão do extrato. Atualize as entradas e tente novamente',
        );
      }
    }

    let receivedAt: Date | null = null;
    if (state === 'received') {
      const receipt = await tx.entryReceipt.upsert({
        where: { entryId_month: { entryId: id, month } },
        update: statementImportKey ? { statementImportKey } : {},
        create: {
          entryId: id,
          month,
          amount:
            isMonthlySalary && salaryVersion
              ? salaryVersion.amount
              : existing.amount,
          receivedAt: isOneTimeIncome
            ? dayKeyToDate(options.receivedOn!, 'noon')
            : new Date(),
          statementImportKey: statementImportKey ?? null,
        },
      });
      receivedAt = receipt.receivedAt;
    } else {
      await tx.entryReceipt.deleteMany({ where: { entryId: id, month } });
    }

    if (isMonthlySalary) {
      if (state === 'waiting') {
        await tx.salaryHold.upsert({
          where: { entryId_month: { entryId: id, month } },
          update: {},
          create: { entryId: id, month },
        });
      } else {
        await tx.salaryHold.deleteMany({ where: { entryId: id, month } });
      }
      await tx.entry.update({
        where: { id },
        data: salaryReceiptFields(state, month, receivedAt),
      });
    } else if (
      (state === 'received' && !oneOffReceipt) ||
      (state === 'waiting' && oneOffReceipt)
    ) {
      // Monotonic optimistic version: protects against stale requests, including
      // replay after undo, even when two transactions execute within one ms.
      const nextUpdatedAt = new Date(
        Math.max(Date.now(), existing.updatedAt.getTime() + 1),
      );
      const { count } = await tx.entry.updateMany({
        where: { id, userId, updatedAt: existing.updatedAt },
        data: { updatedAt: nextUpdatedAt },
      });
      if (count !== 1) throw conflict(CONFLICT_MESSAGE);
    }

    return tx.entry.findFirstOrThrow({
      where: { id, userId, archivedAt: null, systemOrigin: 'manual' },
      include: entryInclude,
    });
  });
}

/** Campos denormalizados do salário mensal para cada estado de recebimento. */
export function salaryReceiptFields(
  state: ReceiptState,
  month: string,
  receivedAt: Date | null,
) {
  if (state === 'received') {
    return { receivedForMonth: month, receiptHoldForMonth: null, receivedAt };
  }
  if (state === 'waiting') {
    return {
      receivedForMonth: null,
      receiptHoldForMonth: month,
      receivedAt: null,
    };
  }
  return {
    receivedForMonth: null,
    receiptHoldForMonth: null,
    receivedAt: null,
  };
}
