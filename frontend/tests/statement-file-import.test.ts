import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createStatementImportMarker,
  defaultStatementDecision,
  findStatementImportRecord,
  findStatementMatches,
  getStatementRowsToApply,
  parseStatementFileBytes,
  parseStatementText,
  reserveStatementMatches,
  statementMatchDecision,
  statementMatchOccurrenceKey,
  type StatementRowDecision,
} from '../src/lib/statement-file-import.ts';

function itemAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item, `Expected an item at index ${index}`);
  return item;
}

test('OFX byte imports honor declared Windows-1252 before computing fallback identity', () => {
  const bodyPrefix = [
    '<OFX><BANKMSGSRSV1><STMTTRS><CURDEF>BRL</CURDEF>',
    '<BANKACCTFROM><BANKID>0001<ACCTID>synthetic-account<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-25.40<NAME>Farm',
  ].join('');
  const bodySuffix = 'cia sintetica</STMTTRN></BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>';
  const legacyPrefix = new TextEncoder().encode([
    'OFXHEADER:100',
    'DATA:OFXSGML',
    'VERSION:102',
    'ENCODING:USASCII',
    'CHARSET:1252',
    'SECURITY:NONE',
    'OLDFILEUID:NONE',
    'NEWFILEUID:NONE',
    `${bodyPrefix}`,
  ].join('\n'));
  const legacySuffix = new TextEncoder().encode(bodySuffix);
  const legacyBytes = new Uint8Array(legacyPrefix.length + 1 + legacySuffix.length);
  legacyBytes.set(legacyPrefix);
  legacyBytes[legacyPrefix.length] = 0xe1;
  legacyBytes.set(legacySuffix, legacyPrefix.length + 1);

  const options = {
    format: 'ofx' as const,
    kind: 'bank' as const,
    accountId: 'synthetic-account',
  };
  const legacy = parseStatementFileBytes(legacyBytes, options);
  const utf8 = parseStatementFileBytes(
    new TextEncoder().encode(`${bodyPrefix}á${bodySuffix}`),
    options,
  );

  assert.deepEqual(legacy.errors, []);
  assert.equal(itemAt(legacy.transactions, 0).description, 'Farmácia sintetica');
  assert.equal(
    itemAt(legacy.transactions, 0).recordIdentity,
    itemAt(utf8.transactions, 0).recordIdentity,
  );
});

test('OFX byte imports accept declared US-ASCII without a charset', () => {
  const ofx = [
    'OFXHEADER:100',
    'DATA:OFXSGML',
    'VERSION:102',
    'ENCODING:USASCII',
    'SECURITY:NONE',
    'OLDFILEUID:NONE',
    'NEWFILEUID:NONE',
    '<OFX><BANKMSGSRSV1><STMTTRS><CURDEF>BRL</CURDEF>',
    '<BANKACCTFROM><BANKID>0001<ACCTID>synthetic-account<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-25.40<NAME>Cafe exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
  ].join('\n');

  const result = parseStatementFileBytes(new TextEncoder().encode(ofx), {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.errors, []);
  assert.equal(itemAt(result.transactions, 0).description, 'Cafe exemplo');
});

test('CSV byte imports reject undeclared invalid UTF-8 instead of replacing accented text', () => {
  const prefix = new TextEncoder().encode('date,description,amount\n2026-12-14,Caf');
  const suffix = new TextEncoder().encode(' sintético,-12.50');
  const bytes = new Uint8Array(prefix.length + 1 + suffix.length);
  bytes.set(prefix);
  bytes[prefix.length] = 0xe9;
  bytes.set(suffix, prefix.length + 1);

  assert.throws(
    () => parseStatementFileBytes(bytes, {
      format: 'csv',
      kind: 'bank',
      accountId: 'synthetic-account',
    }),
    /codifica[cç][aã]o.*UTF-8/i,
  );
});

test('statement match decisions satisfy the row decision contract', () => {
  const decision: StatementRowDecision = statementMatchDecision({
    id: 'monthly-expense',
    decisionKey: '["monthly-expense","2026-11"]',
  });

  assert.equal(decision, 'match:["monthly-expense","2026-11"]');
});

test('OFX statement rows keep stable identities and signed BRL values', async () => {
  const ofx = `
    <OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS>
    <BANKACCTFROM><BANKID>0001<ACCTID>synthetic-account
    <BANKTRANLIST>
      <STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261214<TRNAMT>-25.40<FITID>synthetic-001<NAME>Mercado exemplo</STMTTRN>
      <STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261215<TRNAMT>130.00<FITID>synthetic-002<MEMO>Reembolso exemplo</STMTTRN>
    </BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>
  `;

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.transactions.length, 2);
  const first = itemAt(result.transactions, 0);
  const second = itemAt(result.transactions, 1);
  assert.equal(first.date, '2026-12-14');
  assert.equal(first.description, 'Mercado exemplo');
  assert.equal(first.signedAmount, '-25.40');
  assert.equal(first.direction, 'debit');
  assert.equal(first.billId, null);
  assert.equal(
    first.recordIdentity,
    JSON.stringify(['file:bank:ofx', 'synthetic-account', 'synthetic-001']),
  );
  assert.equal(second.signedAmount, '130.00');
  assert.equal(second.direction, 'credit');
});

test('CSV DTPOSTED headers accept OFX compact date and datetime forms', () => {
  const csv = [
    'dtposted,description,amount',
    '20261214,Data pura,-1.00',
    '2026121412,Data com hora parcial,-2.00',
    '202612141230,Data com hora e minuto,-3.00',
    '20261214123000,Data com hora,-4.00',
    '20261214123000.000,Data com fração,-5.00',
    '20261214123000[-3:BRT],Data com fuso,-6.00',
    '20261214123000.000[5.5:IST],Data com fuso fracionário,-7.00',
  ].join('\n');

  const result = parseStatementText(csv, {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.transactions.map((transaction) => transaction.date), [
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
  ]);
});

test('OFX DTPOSTED preserves its calendar date across valid precision and timezone forms', () => {
  const ofx = [
    '<OFX><BANKMSGSRSV1><STMTTRS><CURDEF>BRL</CURDEF><BANKTRANLIST>',
    '<DTSTART>20261201000000[-3:BRT]<DTEND>20261231235959.000[-3:BRT]',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-1.00<FITID>synthetic-date<NAME>Data pura</STMTTRN>',
    '<STMTTRN><DTPOSTED>2026121412<TRNAMT>-2.00<FITID>synthetic-hour<NAME>Data com hora parcial</STMTTRN>',
    '<STMTTRN><DTPOSTED>202612141230<TRNAMT>-3.00<FITID>synthetic-minute<NAME>Data com hora e minuto</STMTTRN>',
    '<STMTTRN><DTPOSTED>20261214123000<TRNAMT>-4.00<FITID>synthetic-time<NAME>Data com hora</STMTTRN>',
    '<STMTTRN><DTPOSTED>20261214123000.000<TRNAMT>-5.00<FITID>synthetic-fraction<NAME>Data com fração</STMTTRN>',
    '<STMTTRN><DTPOSTED>20261214123000[-3:BRT]<TRNAMT>-6.00<FITID>synthetic-zone<NAME>Data com fuso</STMTTRN>',
    '<STMTTRN><DTPOSTED>20261214123000.000[5.5:IST]<TRNAMT>-7.00<FITID>synthetic-fractional-zone<NAME>Data com fuso fracionário</STMTTRN>',
    '</BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.transactions.map((transaction) => transaction.date), [
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
    '2026-12-14',
  ]);
});

test('compact datetime imports reject time and timezone values outside OFX ranges', () => {
  const csv = [
    'dtposted,description,amount',
    '20261214240000,Hora inválida,-1.00',
    '20261214126000,Minuto inválido,-2.00',
    '20261214123061,Segundo inválido,-3.00',
    '20261214123000.000[-13:BRT],Fuso inválido,-4.00',
  ].join('\n');

  const result = parseStatementText(csv, {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.transactions, []);
  assert.deepEqual(result.errors.map((error) => error.rowNumber), [2, 3, 4, 5]);
});

test('OFX treats points as decimal and rejects amounts with nonzero sub-cent precision', () => {
  const ofx = [
    '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL</CURDEF><BANKTRANLIST>',
    '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261214<TRNAMT>-1.230<FITID>synthetic-exact<NAME>Compra sintética</STMTTRN>',
    '<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261215<TRNAMT>-1.005<FITID>synthetic-sub-cent<NAME>Compra sintética</STMTTRN>',
    '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.transactions.map((transaction) => transaction.signedAmount), ['-1.23']);
  assert.deepEqual(result.errors.map((error) => error.rowNumber), [2]);
  assert.match(itemAt(result.errors, 0).message, /precis[aã]o inv[aá]lida/i);
});

test('OFX rejects multiple source accounts that reuse a FITID', () => {
  const ofx = [
    '<OFX><BANKMSGSRSV1>',
    '<STMTTRS><CURDEF>BRL</CURDEF><BANKACCTFROM><BANKID>0001<ACCTID>synthetic-account-a<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-25.40<FITID>reused-fitid<NAME>Mercado exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS>',
    '<STMTTRS><CURDEF>BRL</CURDEF><BANKACCTFROM><BANKID>0002<ACCTID>synthetic-account-b<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261215<TRNAMT>-10.00<FITID>reused-fitid<NAME>Farmácia exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'conta-importada',
  });

  assert.deepEqual(result.transactions, []);
  assert.match(result.errors[0]?.message ?? '', /mais de uma conta de origem/i);
});

test('OFX rejects transaction statement blocks when one source account is unidentified', () => {
  const ofx = [
    '<OFX><BANKMSGSRSV1>',
    '<STMTRS><CURDEF>BRL</CURDEF><BANKACCTFROM><BANKID>0001<ACCTID>synthetic-account-a<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-25.40<FITID>reused-fitid<NAME>Mercado exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTRS>',
    '<STMTRS><CURDEF>BRL</CURDEF><BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261215<TRNAMT>-10.00<FITID>reused-fitid<NAME>Farmacia exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTRS></BANKMSGSRSV1></OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'conta-importada',
  });

  assert.deepEqual(result.transactions, []);
  assert.match(result.errors[0]?.message ?? '', /mais de uma conta de origem/i);
});

test('OFX allows separate statement blocks from the same source account', () => {
  const ofx = [
    '<OFX><BANKMSGSRSV1>',
    '<STMTTRS><CURDEF>BRL</CURDEF><BANKACCTFROM><BANKID>0001<BRANCHID>0002<ACCTID>synthetic-account<ACCTTYPE>CHECKING<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-25.40<FITID>synthetic-001<NAME>Mercado exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS>',
    '<STMTTRS><CURDEF>BRL</CURDEF><BANKACCTFROM><BANKID>0001<BRANCHID>0002<ACCTID>synthetic-account<ACCTTYPE>CHECKING<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261215<TRNAMT>-10.00<FITID>synthetic-002<NAME>Farmácia exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'conta-importada',
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.transactions.length, 2);
});

test('OFX rejects multiple source accounts without account identifiers', () => {
  const ofx = [
    '<OFX><BANKMSGSRSV1>',
    '<STMTTRS><CURDEF>BRL</CURDEF><BANKACCTFROM><BANKID>0001<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-25.40<FITID>synthetic-001<NAME>Mercado exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS>',
    '<STMTTRS><CURDEF>BRL</CURDEF><BANKACCTFROM><BANKID>0002<BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261215<TRNAMT>-10.00<FITID>synthetic-002<NAME>Farmácia exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'conta-importada',
  });

  assert.deepEqual(result.transactions, []);
  assert.match(result.errors[0]?.message ?? '', /não identifica todas as contas/i);
});

test('OFX SGML rows without closing tags are parsed as separate transactions', () => {
  const ofx = [
    '<OFX>',
    '<BANKMSGSRSV1>',
    '<STMTTRS>',
    '<CURDEF>BRL',
    '<BANKTRANLIST>',
    '<STMTTRN>',
    '<TRNTYPE>DEBIT',
    '<DTPOSTED>20261214120000[-3:BRT]',
    '<TRNAMT>-25.40',
    '<FITID>synthetic-sgml-001',
    '<NAME>Mercado exemplo',
    '<STMTTRN>',
    '<TRNTYPE>CREDIT',
    '<DTPOSTED>20261215120000[-3:BRT]',
    '<TRNAMT>130.00',
    '<FITID>synthetic-sgml-002',
    '<NAME>Reembolso exemplo',
    '</BANKTRANLIST>',
    '</STMTTRS>',
    '</BANKMSGSRSV1>',
    '</OFX>',
  ].join('\n');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.transactions.map((row) => row.date), ['2026-12-14', '2026-12-15']);
  assert.deepEqual(result.transactions.map((row) => row.transactionId), [
    'synthetic-sgml-001',
    'synthetic-sgml-002',
  ]);
});

test('OFX entity decoding does not decode nested entities twice', () => {
  const result = parseStatementText(
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-2.00<NAME>&amp;lt;tag&amp;gt;</STMTTRN>',
    { format: 'ofx', kind: 'bank', accountId: 'synthetic-account' },
  );
  const transaction = itemAt(result.transactions, 0);

  assert.equal(transaction.description, '&lt;tag&gt;');
});

test('OFX XML fields accept values that begin on the next line', () => {
  const result = parseStatementText([
    '<OFX><BANKMSGSRSV1><STMTTRS><CURDEF>BRL</CURDEF><BANKTRANLIST>',
    '<STMTTRN>',
    '  <DTPOSTED>\n    20261214\n  </DTPOSTED>',
    '  <TRNAMT>\n    -25.40\n  </TRNAMT>',
    '  <FITID>\n    synthetic-xml-multiline-001\n  </FITID>',
    '  <NAME>\n    Mercado exemplo\n  </NAME>',
    '</STMTTRN></BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
  ].join('\n'), {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.errors, []);
  assert.equal(result.transactions.length, 1);
  const transaction = itemAt(result.transactions, 0);
  assert.equal(transaction.date, '2026-12-14');
  assert.equal(transaction.signedAmount, '-25.40');
  assert.equal(transaction.transactionId, 'synthetic-xml-multiline-001');
  assert.equal(transaction.description, 'Mercado exemplo');
});

test('CSV supports Brazilian amounts and positive card purchases', () => {
  const csv = [
    'Data;Descrição;Valor;ID',
    '14/12/2026;"Mercado, centro";"R$ 1.234,56";synthetic-card-001',
    '15/12/2026;Estorno exemplo;-35,90;synthetic-card-002',
  ].join('\n');

  const result = parseStatementText(csv, {
    format: 'csv',
    kind: 'card',
    accountId: 'synthetic-card',
    cardPurchaseSign: 'positive',
  });

  assert.deepEqual(result.errors, []);
  const first = itemAt(result.transactions, 0);
  const second = itemAt(result.transactions, 1);
  assert.equal(first.description, 'Mercado, centro');
  assert.equal(first.signedAmount, '-1234.56');
  assert.equal(first.direction, 'debit');
  assert.equal(second.signedAmount, '35.90');
  assert.equal(second.direction, 'credit');
});

test('CSV keeps BRL rows and rejects foreign currencies declared per row', () => {
  const result = parseStatementText([
    'date,description,amount,currency',
    '2026-12-14,Compra sintética BRL,-25.40,BRL',
    '2026-12-15,Compra sintética USD,-10.00,USD',
  ].join('\n'), {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.transactions.map((row) => [row.description, row.signedAmount]), [
    ['Compra sintética BRL', '-25.40'],
  ]);
  assert.equal(result.errors.length, 1);
  assert.equal(itemAt(result.errors, 0).rowNumber, 3);
  assert.match(itemAt(result.errors, 0).message, /USD.*BRL/);
});

test('OFX statements in a foreign currency expose no importable transactions', () => {
  const result = parseStatementText(
    '<OFX><BANKMSGSRSV1><STMTTRS><CURDEF>\n  USD\n</CURDEF><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261214<TRNAMT>-25.40<FITID>usd-001<NAME>Mercado exemplo</STMTTRN></BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
    { format: 'ofx', kind: 'bank', accountId: 'synthetic-account' },
  );

  assert.deepEqual(result.transactions, []);
  assert.match(result.errors[0]?.message ?? '', /USD.*BRL/);
});

test('OFX rejects a foreign currency declared by a later statement block', () => {
  const ofx = [
    '<OFX>',
    '<STMTTRS><CURDEF>BRL</CURDEF><BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-25.40<FITID>brl-001<NAME>Mercado exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS>',
    '<STMTTRS><CURDEF>USD</CURDEF><BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261215<TRNAMT>-10.00<FITID>usd-001<NAME>Compra exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS>',
    '</OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.transactions, []);
  assert.match(result.errors[0]?.message ?? '', /USD.*BRL/);
});

test('OFX validates each transaction currency without mistaking original currency for current currency', () => {
  const ofx = [
    '<OFX><BANKMSGSRSV1><STMTTRS><CURDEF>BRL</CURDEF><BANKTRANLIST>',
    '<STMTTRN><DTPOSTED>20261214<TRNAMT>-10.00<FITID>synthetic-usd-001<NAME>Compra estrangeira exemplo<CURRENCY><CURSYM>USD</CURSYM></CURRENCY></STMTTRN>',
    '<STMTTRN><DTPOSTED>20261215<TRNAMT>-12.34<FITID>synthetic-brl-002<NAME>Compra BRL exemplo<CURRENCY><CURSYM>BRL</CURSYM></CURRENCY></STMTTRN>',
    '<STMTTRN><DTPOSTED>20261216<TRNAMT>-25.40<FITID>synthetic-orig-usd-003<NAME>Compra convertida exemplo<ORIGCURRENCY><CURRATE>5.00<CURSYM>USD</CURSYM></ORIGCURRENCY></STMTTRN>',
    '<STMTTRN><DTPOSTED>20261217<TRNAMT>-8.75<FITID>synthetic-brl-004<NAME>Compra local exemplo</STMTTRN>',
    '</BANKTRANLIST></STMTTRS></BANKMSGSRSV1></OFX>',
  ].join('');

  const result = parseStatementText(ofx, {
    format: 'ofx',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.transactions.map((row) => [row.transactionId, row.signedAmount]), [
    ['synthetic-brl-002', '-12.34'],
    ['synthetic-orig-usd-003', '-25.40'],
    ['synthetic-brl-004', '-8.75'],
  ]);
  assert.equal(result.errors.length, 1);
  assert.equal(itemAt(result.errors, 0).rowNumber, 1);
  assert.match(itemAt(result.errors, 0).message, /USD.*BRL/);
});

test('CSV accepts common bank headings with separate debit and credit columns', () => {
  const csv = [
    'Data de lançamento;Histórico;Débito (R$);Crédito (R$);Documento',
    '14/12/2026;Mercado exemplo;25,40;;synthetic-debit-001',
    '15/12/2026;Reembolso exemplo;;130,00;synthetic-credit-001',
  ].join('\n');

  const result = parseStatementText(csv, {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.transactions.map((row) => [row.direction, row.signedAmount]), [
    ['debit', '-25.40'],
    ['credit', '130.00'],
  ]);
  assert.deepEqual(result.transactions.map((row) => row.transactionId), [
    'synthetic-debit-001',
    'synthetic-credit-001',
  ]);
});

test('CSV fallback identities survive row reordering and retain duplicate rows', () => {
  const first = [
    'date,description,amount',
    '2026-12-14,Café exemplo,-12.50',
    '2026-12-14,Café exemplo,-12.50',
    '2026-12-15,Transporte exemplo,-8.00',
  ].join('\n');
  const reordered = [
    'date,description,amount',
    '2026-12-15,Transporte exemplo,-8.00',
    '2026-12-14,Café exemplo,-12.50',
    '2026-12-14,Café exemplo,-12.50',
  ].join('\n');

  const identities = (contents: string) =>
    parseStatementText(contents, {
      format: 'csv',
      kind: 'bank',
      accountId: 'synthetic-account',
    })
      .transactions.map((transaction) => transaction.recordIdentity)
      .sort();

  assert.deepEqual(identities(reordered), identities(first));
  assert.equal(new Set(identities(first)).size, 3);
});

test('CSV generic references preserve reimports and distinguish different movements', async () => {
  const singleMovement = [
    'date,description,amount,reference',
    '2026-12-14,Conta de luz,-40.00,fatura-001',
  ].join('\n');
  const sameMovement = parseStatementText(singleMovement, {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  }).transactions[0];
  const reimportedMovement = parseStatementText(singleMovement, {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  }).transactions[0];
  const repeatedReference = parseStatementText([
    'date,description,amount,reference',
    '2026-12-14,Conta de luz,-40.00,fatura-001',
    '2026-12-14,Conta de luz,-60.00,fatura-001',
    '2026-12-15,Conta de luz,-40.00,fatura-001',
  ].join('\n'), {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  }).transactions;

  assert.ok(sameMovement);
  assert.ok(reimportedMovement);
  assert.equal(
    await createStatementImportMarker(sameMovement),
    await createStatementImportMarker(reimportedMovement),
  );
  assert.equal(new Set(repeatedReference.map((transaction) => transaction.recordIdentity)).size, 3);
  assert.equal(
    new Set(await Promise.all(repeatedReference.map(createStatementImportMarker))).size,
    3,
  );
});

test('CSV document and code columns do not act as unique transaction IDs', () => {
  for (const column of ['documento', 'codigo', 'code']) {
    const result = parseStatementText([
      `date,description,amount,${column}`,
      '2026-12-14,Conta de luz,-40.00,fatura-001',
      '2026-12-14,Conta de luz,-60.00,fatura-001',
      '2026-12-15,Conta de luz,-40.00,fatura-001',
    ].join('\n'), {
      format: 'csv',
      kind: 'bank',
      accountId: 'synthetic-account',
    });

    assert.equal(new Set(result.transactions.map((transaction) => transaction.recordIdentity)).size, 3);
  }
});

test('CSV reports malformed rows instead of silently treating them as zero', () => {
  const result = parseStatementText(
    'data,descricao,valor\n14/12/2026,Transação válida,-2,50\n31/02/2026,Data inválida,4.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  );

  assert.equal(result.transactions.length, 0);
  assert.equal(result.errors.length, 2);
  assert.match(itemAt(result.errors, 0).message, /valor|colunas/i);
  assert.match(itemAt(result.errors, 1).message, /data/i);
});

test('CSV rejects dates with trailing invalid characters', () => {
  const result = parseStatementText(
    'date,description,amount\n2026-12-14xyz,Compra sintética,-2.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  );

  assert.equal(result.transactions.length, 0);
  assert.match(itemAt(result.errors, 0).message, /data/i);
});

test('CSV rejects amounts above the finance API decimal limit', () => {
  const result = parseStatementText(
    'date,description,amount\n2026-12-14,Valor fora do limite,10000000000.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  );

  assert.equal(result.transactions.length, 0);
  assert.match(itemAt(result.errors, 0).message, /valor/i);
});

test('CSV rejects invalid digit grouping and preserves both decimal conventions', () => {
  const invalid = parseStatementText(
    'date;description;amount\n2026-12-14;Invalid grouping;-1,2345',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  );
  assert.deepEqual(invalid.transactions, []);
  assert.deepEqual(invalid.errors.map((error) => error.rowNumber), [2]);

  const valid = parseStatementText([
    'date;description;amount',
    '2026-12-14;Brazilian decimal;1.234,56',
    '2026-12-15;US decimal;1,234.56',
  ].join('\n'), { format: 'csv', kind: 'bank', accountId: 'synthetic-account' });

  assert.deepEqual(valid.errors, []);
  assert.deepEqual(valid.transactions.map((transaction) => transaction.signedAmount), [
    '1234.56',
    '1234.56',
  ]);
});

test('CSV rejects files above the transaction row limit before building review data', () => {
  const csv = [
    'date,description,amount',
    ...Array.from({ length: 2_001 }, (_, index) => `2026-12-14,Compra sintética ${index},-1.00`),
  ].join('\n');

  const result = parseStatementText(csv, {
    format: 'csv',
    kind: 'bank',
    accountId: 'synthetic-account',
  });

  assert.equal(result.transactions.length, 0);
  assert.equal(result.errors.length, 1);
  assert.match(itemAt(result.errors, 0).message, /2000 movimentações/);
});

test('import marker is stable for a normalized transaction identity', async () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount,id\n2026-12-14,Compra exemplo,-5.00,synthetic-001',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  assert.equal(
    await createStatementImportMarker(transaction),
    await createStatementImportMarker(transaction),
  );
});

test('reconciliation only suggests same-side records with matching amount and nearby dates', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Mercado exemplo,-25.40',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      { id: 'expense-exact', kind: 'expense', name: 'Mercado exemplo', amount: 25.4, occurredAt: '2026-12-14' },
      { id: 'expense-far', kind: 'expense', name: 'Mercado exemplo', amount: 25.4, occurredAt: '2026-11-14' },
      { id: 'entry-wrong-side', kind: 'entry', name: 'Mercado exemplo', amount: 25.4, date: '2026-12-14' },
    ],
    { kind: 'bank' },
  );

  assert.deepEqual(matches.map((match) => match.id), ['expense-exact']);
  assert.equal(itemAt(matches, 0).confidence, 'exact');
});

test('card purchase reconciliation stays within the selected card', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Compra exemplo,25.40',
    { format: 'csv', kind: 'card', accountId: 'synthetic-card-a', cardPurchaseSign: 'positive' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      { id: 'expense-card-a', kind: 'expense', name: 'Compra exemplo', amount: 25.4, cardId: 'card-a', occurredAt: '2026-12-14' },
      { id: 'expense-card-b', kind: 'expense', name: 'Compra exemplo', amount: 25.4, cardId: 'card-b', occurredAt: '2026-12-14' },
    ],
    { kind: 'card', cardId: 'card-a' },
  );

  assert.deepEqual(matches.map((match) => match.id), ['expense-card-a']);
});

test('bank reconciliation does not suggest a purchase paid entirely by card', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Compra exemplo,-25.40',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  assert.deepEqual(findStatementMatches(
    transaction,
    [{
      id: 'expense-card-only',
      kind: 'expense',
      name: 'Compra exemplo',
      amount: 25.4,
      frequency: 'mensal',
      cardId: 'card-a',
      hasCashComponent: false,
      occurredAt: '2026-12-14',
    }],
    { kind: 'bank' },
  ), []);
});

test('a reopened import stays linked to the recurring expense that its payment marked', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount,id\n2026-12-14,Aluguel exemplo,-1300.00,synthetic-payment-001',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const marker = `arquivo-import:${'a'.repeat(64)}`;
  const records = [
    {
      id: 'expense-already-paid',
      kind: 'expense' as const,
      name: 'Aluguel exemplo',
      amount: 1300,
      frequency: 'mensal',
      hasCashComponent: true,
      payments: [{
        month: '2026-12',
        amount: 1300,
        paidAt: '2026-12-14',
        statementImportKey: marker,
      }],
    },
    {
      id: 'expense-still-pending',
      kind: 'expense' as const,
      name: 'Aluguel exemplo',
      amount: 1300,
      frequency: 'mensal',
      hasCashComponent: true,
      payments: [],
    },
  ];

  const importedRecord = findStatementImportRecord(records, marker, '2026-12');
  assert.equal(importedRecord?.id, 'expense-already-paid');
  const matches = findStatementMatches(transaction, records, {
    kind: 'bank',
    importedRecordId: importedRecord?.id,
  });
  assert.deepEqual(matches.map((match) => match.id), ['expense-already-paid']);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: true,
  }), 'ignore');
});

test('a reopened import stays linked to the one-off entry receipt that it confirmed', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount,id\n2026-12-14,Freelance exemplo,130.00,synthetic-income-001',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const marker = `arquivo-import:${'b'.repeat(64)}`;
  const records = [{
    id: 'entry-already-confirmed',
    kind: 'entry' as const,
    name: 'Freelance exemplo',
    amount: 130,
    frequency: 'unica',
    date: '2026-12-14',
    receipts: [{
      month: '2026-12',
      amount: 130,
      receivedAt: '2026-12-14T12:00:00.000Z',
      statementImportKey: marker,
    }],
  }, {
    id: 'entry-still-pending',
    kind: 'entry' as const,
    name: 'Freelance exemplo',
    amount: 130,
    frequency: 'unica',
    date: '2026-12-14',
    receipts: [],
  }] as Parameters<typeof findStatementImportRecord>[0];

  const importedRecord = findStatementImportRecord(records, marker, '2026-12');
  assert.equal(importedRecord?.id, 'entry-already-confirmed');

  const matches = findStatementMatches(transaction, records, {
    kind: 'bank',
    importedRecordId: importedRecord?.id,
  });
  assert.deepEqual(matches.map((match) => match.id), ['entry-already-confirmed']);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: true,
  }), 'ignore');
});

test('monthly bank matches use the PIX share of a split expense', () => {
  const parse = (amount: string) => itemAt(parseStatementText(
    `date,description,amount\n2026-12-14,Aluguel exemplo,${amount}`,
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const splitExpense = {
    id: 'expense-split',
    kind: 'expense' as const,
    name: 'Aluguel exemplo',
    amount: 100,
    cashAmount: 40,
    frequency: 'mensal',
    hasCashComponent: true,
    occurredAt: '2026-12-14',
  };

  const cashMatches = findStatementMatches(parse('-40.00'), [splitExpense], { kind: 'bank' });
  assert.deepEqual(cashMatches.map((match) => match.id), ['expense-split']);
  assert.equal(itemAt(cashMatches, 0).needsPaymentConfirmation, true);
  assert.deepEqual(findStatementMatches(parse('-100.00'), [splitExpense], { kind: 'bank' }), []);
});

test('monthly bank matching uses the saved payment amount and month across a boundary', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2027-02-01,Aluguel exemplo,-40.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const expense = {
    id: 'expense-monthly',
    kind: 'expense' as const,
    name: 'Aluguel exemplo',
    amount: 60,
    cashAmount: 60,
    frequency: 'mensal',
    hasCashComponent: true,
    occurredAt: '2027-02-01',
    payments: [{ month: '2027-01', amount: 40, paidAt: '2027-01-31' }],
  };

  const priorMonthMatch = itemAt(findStatementMatches(transaction, [expense], { kind: 'bank' }), 0);
  assert.equal(priorMonthMatch.occurrenceMonth, '2027-01');
  assert.equal(priorMonthMatch.needsPaymentAssociation, true);
  assert.equal(priorMonthMatch.needsPaymentConfirmation, false);
  assert.equal(defaultStatementDecision({
    matches: [priorMonthMatch],
    duplicatedInFile: false,
    importedBefore: false,
  }), 'ignore');

  const currentMonthPayment = {
    ...expense,
    payments: [{ month: '2027-02', amount: 40, paidAt: '2027-02-01' }],
  };
  const match = itemAt(findStatementMatches(transaction, [currentMonthPayment], { kind: 'bank' }), 0);
  assert.equal(match.occurrenceMonth, '2027-02');
  assert.equal(match.needsPaymentConfirmation, false);
  assert.equal(match.needsPaymentAssociation, true);
});

test('a historical monthly PIX payment still matches after the current expense becomes card-only', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-11-30,Aluguel exemplo,-40.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const expense = {
    id: 'expense-card-only-now',
    kind: 'expense' as const,
    name: 'Aluguel exemplo',
    amount: 100,
    cashAmount: 0,
    frequency: 'mensal',
    hasCashComponent: false,
    payments: [{ month: '2026-11', amount: 40, paidAt: '2026-11-30' }],
  };

  const matches = findStatementMatches(transaction, [expense], { kind: 'bank' });

  assert.deepEqual(matches.map((match) => match.id), ['expense-card-only-now']);
  assert.equal(itemAt(matches, 0).needsPaymentAssociation, true);
  assert.equal(itemAt(matches, 0).needsPaymentConfirmation, false);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: false,
  }), 'match:expense-card-only-now');
});

for (const boundary of [
  { name: 'month', transactionDate: '2026-12-01', paidAt: '2026-11-30', paymentMonth: '2026-11' },
  { name: 'year', transactionDate: '2027-01-01', paidAt: '2026-12-31', paymentMonth: '2026-12' },
]) {
  test(`one-off payment association keeps its saved month across the ${boundary.name} boundary`, () => {
    const transaction = itemAt(parseStatementText(
      `date,description,amount\n${boundary.transactionDate},Compra exemplo,-25.00`,
      { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
    ).transactions, 0);
    const payment = {
      month: boundary.paymentMonth,
      amount: 25,
      paidAt: boundary.paidAt,
      statementImportKey: null,
    };
    const expense = {
      id: 'expense-one-off-boundary',
      kind: 'expense' as const,
      name: 'Compra exemplo',
      amount: 25,
      frequency: 'unica',
      occurredAt: boundary.paidAt,
      payments: [payment],
    };

    const match = itemAt(findStatementMatches(transaction, [expense], { kind: 'bank' }), 0);

    assert.equal(match.occurrenceMonth, boundary.paymentMonth);
    assert.equal(match.needsPaymentAssociation, true);
    assert.equal(defaultStatementDecision({
      matches: [match],
      duplicatedInFile: false,
      importedBefore: false,
    }), 'ignore');
    const marker = `arquivo-import:${'d'.repeat(64)}`;
    const persistedExpense = {
      ...expense,
      payments: [{ ...payment, statementImportKey: marker }],
    };
    assert.equal(
      findStatementImportRecord([persistedExpense], marker, boundary.transactionDate.slice(0, 7))?.id,
      expense.id,
    );
  });
}

test('a monthly bank match across a month boundary offers the saved and pending occurrences separately', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-01,Aluguel exemplo,-40.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const expense = {
    id: 'expense-monthly-boundary',
    kind: 'expense' as const,
    name: 'Aluguel exemplo',
    amount: 40,
    cashAmount: 40,
    frequency: 'mensal',
    hasCashComponent: true,
    occurredAt: '2026-12-01',
    payments: [{ month: '2026-11', amount: 40, paidAt: '2026-11-30' }],
  };

  const matches = findStatementMatches(transaction, [expense], { kind: 'bank' });

  assert.deepEqual(
    matches.map(({ occurrenceMonth, needsPaymentAssociation, needsPaymentConfirmation }) => ({
      occurrenceMonth,
      needsPaymentAssociation,
      needsPaymentConfirmation,
    })).sort((left, right) => left.occurrenceMonth.localeCompare(right.occurrenceMonth)),
    [
      { occurrenceMonth: '2026-11', needsPaymentAssociation: true, needsPaymentConfirmation: false },
      { occurrenceMonth: '2026-12', needsPaymentAssociation: false, needsPaymentConfirmation: true },
    ],
  );
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: false,
  }), 'ignore');
  const priorPayment = matches.find((match) => match.occurrenceMonth === '2026-11');
  const pendingPayment = matches.find((match) => match.occurrenceMonth === '2026-12');
  assert.ok(priorPayment);
  assert.ok(pendingPayment);
  const priorPaymentDecision = statementMatchDecision(priorPayment);
  const pendingPaymentDecision = statementMatchDecision(pendingPayment);
  assert.notEqual(priorPaymentDecision, pendingPaymentDecision);
  assert.equal(
    matches.find((match) => statementMatchDecision(match) === priorPaymentDecision)?.occurrenceMonth,
    '2026-11',
  );
});

test('a cross-month monthly PIX match uses the saved payment amount after the expense becomes card-only', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-01,Aluguel exemplo,-40.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const expense = {
    id: 'expense-monthly-card-only',
    kind: 'expense' as const,
    name: 'Aluguel exemplo',
    amount: 100,
    cashAmount: 0,
    frequency: 'mensal',
    hasCashComponent: false,
    payments: [{ month: '2026-11', amount: 40, paidAt: '2026-11-30' }],
  };

  const matches = findStatementMatches(transaction, [expense], { kind: 'bank' });

  assert.equal(matches.length, 1);
  assert.equal(itemAt(matches, 0).occurrenceMonth, '2026-11');
  assert.equal(itemAt(matches, 0).needsPaymentAssociation, true);
  assert.equal(itemAt(matches, 0).needsPaymentConfirmation, false);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: false,
  }), 'ignore');
});

test('CSV debit and credit columns treat zero as absent and reject two nonzero sides', () => {
  const options = { format: 'csv' as const, kind: 'bank' as const, accountId: 'synthetic-account' };
  const result = parseStatementText([
    'date,description,debit,credit',
    '2026-12-14,Recebimento exemplo,0.00,250.00',
    '2026-12-15,Pagamento exemplo,75.00,0.00',
  ].join('\n'), options);

  assert.deepEqual(result.transactions.map((transaction) => transaction.signedAmount), ['250.00', '-75.00']);
  assert.deepEqual(result.transactions.map((transaction) => transaction.direction), ['credit', 'debit']);
  assert.deepEqual(result.errors, []);

  const ambiguous = parseStatementText([
    'date,description,debit,credit',
    '2026-12-16,Ambíguo exemplo,10.00,20.00',
  ].join('\n'), options);
  assert.deepEqual(ambiguous.transactions, []);
  assert.equal(ambiguous.errors.length, 1);
});

test('CSV rejects either malformed populated side before choosing transaction direction', () => {
  const options = { format: 'csv' as const, kind: 'bank' as const, accountId: 'synthetic-account' };
  const result = parseStatementText([
    'date,description,debit,credit',
    '2026-12-14,Crédito exemplo com débito inválido,invalid,250.00',
    '2026-12-15,Débito exemplo com crédito inválido,75.00,invalid',
  ].join('\n'), options);

  assert.deepEqual(result.transactions, []);
  assert.deepEqual(result.errors.map(({ rowNumber }) => rowNumber), [2, 3]);
});

test('matching an unconfirmed one-off entry marks the imported receipt as confirmable', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Freelance exemplo,130.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      {
        id: 'entry-pending',
        kind: 'entry',
        name: 'Freelance exemplo',
        amount: 130,
        frequency: 'unica',
        date: '2026-12-14',
        updatedAt: '2026-12-15T12:00:00.000Z',
        receipts: [],
      },
    ],
    { kind: 'bank' },
  );

  const match = itemAt(matches, 0);
  assert.equal(match.needsReceiptConfirmation, true);
  assert.equal(match.expectedUpdatedAt, '2026-12-15T12:00:00.000Z');
  assert.deepEqual(
    match.receiptOptions,
    {
      receivedOn: '2026-12-14',
      expectedUpdatedAt: '2026-12-15T12:00:00.000Z',
      expectedAmountCents: 13000,
    },
  );
});

test('matching an unpaid monthly expense can register the statement payment', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Aluguel exemplo,-1300.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      {
        id: 'expense-monthly',
        kind: 'expense',
        name: 'Aluguel exemplo',
        amount: 1300,
        frequency: 'mensal',
        hasCashComponent: true,
      },
    ],
    { kind: 'bank' },
  );

  assert.equal(itemAt(matches, 0).needsPaymentConfirmation, true);
});

test('possible payment matches are not selected for financial updates by default', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-15,Café do bairro,-25.40',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      {
        id: 'expense-unrelated',
        kind: 'expense',
        name: 'Aluguel',
        amount: 25.4,
        frequency: 'mensal',
        hasCashComponent: true,
        occurredAt: '2026-12-14',
      },
    ],
    { kind: 'bank' },
  );

  assert.equal(itemAt(matches, 0).confidence, 'possible');
  assert.equal(itemAt(matches, 0).needsPaymentConfirmation, true);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: false,
  }), 'import');
});

test('unsupported recurring entries do not offer manual receipt confirmation', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-15,Bônus inesperado,130.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      {
        id: 'entry-unrelated',
        kind: 'entry',
        name: 'Freelance mensal',
        amount: 130,
        frequency: 'mensal',
        date: '2026-12-14',
        updatedAt: '2026-12-15T12:00:00.000Z',
        receipts: [],
      },
    ],
    { kind: 'bank' },
  );

  assert.equal(itemAt(matches, 0).confidence, 'possible');
  assert.equal(itemAt(matches, 0).needsReceiptConfirmation, false);
  assert.equal(itemAt(matches, 0).expectedUpdatedAt, undefined);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: true,
  }), 'ignore');
});

test('monthly salary matches use the salary receipt contract', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Salário,3000.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const salary = {
    id: 'entry-salary',
    kind: 'entry' as const,
    type: 'salario',
    name: 'Salário',
    amount: 3000,
    frequency: 'mensal',
    date: '2026-12-14',
    updatedAt: '2026-12-15T12:00:00.000Z',
    salaryVersions: [{ month: '2026-12', amount: 3000 }],
    receipts: [],
  } as Parameters<typeof findStatementMatches>[1][number];

  const match = itemAt(findStatementMatches(transaction, [salary], { kind: 'bank' }), 0);
  assert.equal(match.needsReceiptConfirmation, true);
  assert.equal(match.expectedUpdatedAt, undefined);
  assert.deepEqual(
    match.receiptOptions,
    { expectedAmountCents: 300000 },
  );
});

test('salary matching uses the effective salary version for the statement month', () => {
  const historicalTransaction = itemAt(parseStatementText(
    'date,description,amount\n2026-05-14,Salário,3000.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const currentSalaryAmountOnHistoricalMonth = itemAt(parseStatementText(
    'date,description,amount\n2026-05-14,Salário,4000.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const salary = {
    id: 'entry-raised-salary',
    kind: 'entry' as const,
    type: 'salario',
    name: 'Salário',
    amount: 4000,
    frequency: 'mensal',
    updatedAt: '2026-12-15T12:00:00.000Z',
    salaryVersions: [
      { month: '2026-01', amount: 3000 },
      { month: '2026-06', amount: 4000 },
    ],
    receipts: [],
  } as Parameters<typeof findStatementMatches>[1][number];

  const historicalMatch = itemAt(findStatementMatches(
    historicalTransaction,
    [salary],
    { kind: 'bank' },
  ), 0);
  assert.equal(historicalMatch.needsReceiptConfirmation, true);
  assert.deepEqual(historicalMatch.receiptOptions, {
    expectedAmountCents: 300000,
  });
  assert.deepEqual(findStatementMatches(
    currentSalaryAmountOnHistoricalMonth,
    [salary],
    { kind: 'bank' },
  ), []);
});

test('exact pending receipts remain selected for previously imported rows', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Freelance exemplo,130.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      {
        id: 'entry-exact',
        kind: 'entry',
        name: 'Freelance exemplo',
        amount: 130,
        frequency: 'unica',
        date: '2026-12-14',
        updatedAt: '2026-12-15T12:00:00.000Z',
        receipts: [],
      },
    ],
    { kind: 'bank' },
  );

  assert.equal(itemAt(matches, 0).confidence, 'exact');
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: true,
  }), 'match:entry-exact');
});

test('matching an already received entry does not ask to record it twice', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Freelance exemplo,130.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      {
        id: 'entry-received',
        kind: 'entry',
        name: 'Freelance exemplo',
        amount: 130,
        frequency: 'unica',
        date: '2026-12-14',
        updatedAt: '2026-12-15T12:00:00.000Z',
        receipts: [{ month: '2026-12', amount: 130, receivedAt: '2026-12-14' }],
      },
    ],
    { kind: 'bank' },
  );

  assert.equal(itemAt(matches, 0).needsReceiptConfirmation, false);
});

test('reimport only resumes the entry that holds its transaction marker', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Freelance exemplo,130.00',
    { format: 'csv', kind: 'bank', accountId: 'synthetic-account' },
  ).transactions, 0);
  const marker = `arquivo-import:${'a'.repeat(64)}`;
  const records = [
    {
      id: 'entry-imported',
      kind: 'entry' as const,
      name: 'Freelance exemplo',
      amount: 130,
      frequency: 'unica',
      date: '2026-12-14',
      notes: `Importado por arquivo · ${marker}`,
      receipts: [{ month: '2026-12', amount: 130, receivedAt: '2026-12-14' }],
    },
    {
      id: 'entry-similar-pending',
      kind: 'entry' as const,
      name: 'Freelance exemplo',
      amount: 130,
      frequency: 'unica',
      date: '2026-12-14',
      receipts: [],
    },
  ];

  const importedRecord = findStatementImportRecord(records, marker, '2026-12');
  assert.equal(importedRecord?.id, 'entry-imported');
  assert.equal(findStatementImportRecord([{
    id: 'entry-legacy-import',
    kind: 'entry',
    name: 'Freelance exemplo',
    amount: 130,
    notes: `Importado por arquivo · ${marker}`,
  }], marker, '2026-12')?.id, 'entry-legacy-import');

  const matches = findStatementMatches(transaction, records, {
    kind: 'bank',
    importedRecordId: importedRecord?.id,
  });

  assert.deepEqual(matches.map((match) => match.id), ['entry-imported']);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: true,
  }), 'ignore');
});

test('reimport recognizes the card expense that holds its marker after a rename', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Mercado,25.00',
    {
      format: 'csv',
      kind: 'card',
      accountId: 'synthetic-card',
      cardPurchaseSign: 'positive',
    },
  ).transactions, 0);
  const marker = `arquivo-import:${'c'.repeat(64)}`;
  const records = [
    {
      id: 'expense-card-marked',
      kind: 'expense' as const,
      name: 'Mercado renomeado',
      amount: 25,
      cardId: 'card-1',
      occurredAt: '2026-12-14',
      notes: `Importado por arquivo · ${marker}`,
      payments: [],
    },
    {
      id: 'expense-card-pending',
      kind: 'expense' as const,
      name: 'Mercado',
      amount: 25,
      cardId: 'card-1',
      occurredAt: '2026-12-14',
      payments: [],
    },
  ] as Parameters<typeof findStatementImportRecord>[0];

  const importedRecord = findStatementImportRecord(records, marker, '2026-12');
  assert.equal(importedRecord?.id, 'expense-card-marked');
  const matches = findStatementMatches(transaction, records, {
    kind: 'card',
    cardId: 'card-1',
    importedRecordId: importedRecord?.id,
  });
  assert.deepEqual(matches.map((match) => match.id), ['expense-card-marked']);
  assert.equal(defaultStatementDecision({
    matches,
    duplicatedInFile: false,
    importedBefore: true,
  }), 'ignore');
});

test('card purchase associations require one exact candidate', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Mercado,25.00',
    {
      format: 'csv',
      kind: 'card',
      accountId: 'synthetic-card',
      cardPurchaseSign: 'positive',
    },
  ).transactions, 0);
  const records = [
    {
      id: 'expense-card-a',
      kind: 'expense' as const,
      name: 'Mercado',
      amount: 25,
      cardId: 'card-1',
      occurredAt: '2026-12-14',
      payments: [],
    },
    {
      id: 'expense-card-b',
      kind: 'expense' as const,
      name: 'Mercado',
      amount: 25,
      cardId: 'card-1',
      occurredAt: '2026-12-14',
      payments: [],
    },
  ] as Parameters<typeof findStatementMatches>[1];
  const options = { kind: 'card' as const, cardId: 'card-1' };
  const ambiguousMatches = findStatementMatches(transaction, records, options);

  assert.deepEqual(ambiguousMatches.map((match) => match.id), ['expense-card-a', 'expense-card-b']);
  assert.equal(ambiguousMatches.every((match) => match.needsCardStatementAssociation), true);
  assert.equal(defaultStatementDecision({
    matches: ambiguousMatches,
    duplicatedInFile: false,
    importedBefore: false,
  }), 'ignore');

  const singleMatch = findStatementMatches(transaction, records.slice(0, 1), options);
  assert.equal(singleMatch[0]?.needsCardStatementAssociation, true);
  assert.equal(defaultStatementDecision({
    matches: singleMatch,
    duplicatedInFile: false,
    importedBefore: false,
  }), 'match:expense-card-a');
  assert.equal(defaultStatementDecision({
    matches: singleMatch.map((match) => ({ ...match, confidence: 'possible' as const })),
    duplicatedInFile: false,
    importedBefore: false,
  }), 'ignore');
});

test('bulk apply only includes actionable rows that have been shown', () => {
  const rows = Array.from({ length: 51 }, (_, id) => ({
    id,
    decision: 'import' as const,
    importedBefore: false,
    matches: [],
  }));

  const applyable = getStatementRowsToApply(rows, 50);

  assert.equal(applyable.length, 50);
  assert.equal(applyable.some((row) => row.id === 50), false);
});

test('one existing occurrence cannot be reserved for two statement rows', () => {
  const sharedMatch = {
    id: 'expense-shared',
    kind: 'expense' as const,
    name: 'Mercado exemplo',
    confidence: 'exact' as const,
    reason: 'Mesmo dia e valor',
    needsReceiptConfirmation: false,
    needsPaymentConfirmation: false,
    occurrenceMonth: '2026-12',
  };
  const allocated = reserveStatementMatches([
    { id: 'row-1', matches: [sharedMatch] },
    { id: 'row-2', matches: [sharedMatch] },
  ], (_row, matches) => matches[0] ? statementMatchOccurrenceKey(matches[0]) : undefined);

  assert.deepEqual(allocated[0]?.matches.map((match) => match.id), ['expense-shared']);
  assert.equal(allocated[0]?.matchCollision, false);
  assert.deepEqual(allocated[1]?.matches, []);
  assert.equal(allocated[1]?.matchCollision, true);
  assert.equal(defaultStatementDecision({
    matches: allocated[1]?.matches ?? [],
    duplicatedInFile: false,
    importedBefore: false,
    matchCollision: allocated[1]?.matchCollision,
  }), 'ignore');
});

test('a candidate ignored after a collision does not reserve the next row match', () => {
  const matchA = {
    id: 'expense-a',
    kind: 'expense' as const,
    name: 'Mercado exemplo',
    confidence: 'exact' as const,
    reason: 'Mesmo dia e valor',
    needsReceiptConfirmation: false,
    needsPaymentConfirmation: false,
    occurrenceMonth: '2026-12',
  };
  const matchB = { ...matchA, id: 'expense-b' };
  const allocated = reserveStatementMatches([
    { matches: [matchA], duplicatedInFile: false, importedBefore: false },
    { matches: [matchA, matchB], duplicatedInFile: false, importedBefore: false },
    { matches: [matchB], duplicatedInFile: false, importedBefore: false },
  ], (row, matches, matchCollision) => {
    const decision = defaultStatementDecision({ ...row, matches, matchCollision });
    if (!decision.startsWith('match:')) return undefined;
    const selectedMatch = matches.find((match) => `match:${match.id}` === decision);
    return selectedMatch ? statementMatchOccurrenceKey(selectedMatch) : undefined;
  });

  assert.equal(allocated[1]?.matchCollision, true);
  assert.equal(defaultStatementDecision({
    matches: allocated[1]?.matches ?? [],
    duplicatedInFile: false,
    importedBefore: false,
    matchCollision: allocated[1]?.matchCollision,
  }), 'ignore');
  assert.deepEqual(allocated[2]?.matches.map((match) => match.id), ['expense-b']);
  assert.equal(allocated[2]?.matchCollision, false);
  assert.equal(defaultStatementDecision({
    matches: allocated[2]?.matches ?? [],
    duplicatedInFile: false,
    importedBefore: false,
    matchCollision: allocated[2]?.matchCollision,
  }), 'match:expense-b');
});

test('a reconciled occurrence stays reserved by record and month after refetch', () => {
  const matchA = {
    id: 'expense-a',
    kind: 'expense' as const,
    name: 'Mercado exemplo',
    confidence: 'exact' as const,
    reason: 'Mesmo dia e valor',
    needsReceiptConfirmation: false,
    needsPaymentConfirmation: false,
    occurrenceMonth: '2026-12',
  };
  const matchB = { ...matchA, id: 'expense-b' };
  const allocated = reserveStatementMatches([
    {
      id: 'row-1',
      matches: [matchB, matchA],
      outcome: {
        state: 'reconciled',
        recordId: 'expense-a',
        occurrenceMonth: '2026-12',
      },
    },
    { id: 'row-2', matches: [matchA] },
  ], (row, matches) => {
    if (row.outcome?.state === 'reconciled') {
      return statementMatchOccurrenceKey({
        id: row.outcome.recordId,
        occurrenceMonth: row.outcome.occurrenceMonth,
      });
    }
    const selectedMatch = matches.find((match) => match.confidence === 'exact');
    return selectedMatch ? statementMatchOccurrenceKey(selectedMatch) : undefined;
  });

  assert.deepEqual(allocated[0]?.matches.map((match) => match.id), ['expense-b', 'expense-a']);
  assert.deepEqual(allocated[1]?.matches, []);
  assert.equal(allocated[1]?.matchCollision, true);
  assert.notEqual(
    statementMatchOccurrenceKey({ id: 'expense-a', occurrenceMonth: '2027-01' }),
    statementMatchOccurrenceKey(matchA),
  );
  const separateMonths = reserveStatementMatches([
    { id: 'december-row', matches: [matchA] },
    { id: 'january-row', matches: [{ ...matchA, occurrenceMonth: '2027-01' }] },
  ], (_row, matches) => matches[0] ? statementMatchOccurrenceKey(matches[0]) : undefined);
  assert.equal(separateMonths[0]?.matchCollision, false);
  assert.equal(separateMonths[1]?.matchCollision, false);
});

test('a later reconciled occurrence is reserved before earlier pending rows', () => {
  const sharedMatch = {
    id: 'expense-shared',
    kind: 'expense' as const,
    name: 'Mercado exemplo',
    confidence: 'exact' as const,
    reason: 'Mesmo dia e valor',
    needsReceiptConfirmation: false,
    needsPaymentConfirmation: false,
    occurrenceMonth: '2026-12',
  };
  const allocated = reserveStatementMatches([
    { id: 'pending-row', decision: 'ignore' as const, matches: [sharedMatch], outcome: undefined },
    {
      id: 'completed-row',
      decision: 'ignore' as const,
      matches: [sharedMatch],
      outcome: {
        state: 'reconciled',
        recordId: 'expense-shared',
        occurrenceMonth: '2026-12',
      },
    },
  ], (row, matches) => {
    if (row.outcome?.state === 'reconciled') {
      return statementMatchOccurrenceKey({
        id: row.outcome.recordId,
        occurrenceMonth: row.outcome.occurrenceMonth,
      });
    }
    if (row.decision === 'ignore') return undefined;
    return matches[0] ? statementMatchOccurrenceKey(matches[0]) : undefined;
  }, (row) => row.outcome?.state === 'reconciled' && row.outcome.recordId && row.outcome.occurrenceMonth
    ? statementMatchOccurrenceKey({
      id: row.outcome.recordId,
      occurrenceMonth: row.outcome.occurrenceMonth,
    })
    : undefined);

  assert.deepEqual(allocated[0]?.matches, []);
  assert.equal(allocated[0]?.matchCollision, true);
  assert.deepEqual(allocated[1]?.matches.map((match) => match.id), ['expense-shared']);
  assert.equal(allocated[1]?.matchCollision, false);
});

test('matching a card charge never marks a cash payment from the bank account', () => {
  const transaction = itemAt(parseStatementText(
    'date,description,amount\n2026-12-14,Compra exemplo,25.40',
    { format: 'csv', kind: 'card', accountId: 'synthetic-card', cardPurchaseSign: 'positive' },
  ).transactions, 0);

  const matches = findStatementMatches(
    transaction,
    [
      {
        id: 'expense-card-monthly',
        kind: 'expense',
        name: 'Compra exemplo',
        amount: 25.4,
        frequency: 'mensal',
        cardId: 'synthetic-card',
        hasCashComponent: true,
      },
    ],
    { kind: 'card', cardId: 'synthetic-card' },
  );

  assert.equal(itemAt(matches, 0).needsPaymentConfirmation, false);
});
