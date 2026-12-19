const STATEMENT_IMPORT_KEY_PATTERN = /^arquivo-import:[a-f0-9]{64}$/;
const STATEMENT_IMPORT_NOTE_PATTERN = /arquivo-import:[a-f0-9]{64}/;

export function isStatementImportKey(value: unknown): value is string {
  return typeof value === 'string' && STATEMENT_IMPORT_KEY_PATTERN.test(value);
}

export function statementImportKeyFromNotes(notes: string | null | undefined) {
  return notes?.match(STATEMENT_IMPORT_NOTE_PATTERN)?.[0] ?? null;
}
