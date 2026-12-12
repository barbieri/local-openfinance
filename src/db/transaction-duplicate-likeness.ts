import { readFieldString, readRecord } from '../openfinance/money.js';
import { formatPaymentDocumentKey, readPaymentDocument } from '../openfinance/payment-document.js';
import { toLocalDateKey } from '../utils/local-date.js';
import { compareDuplicateInstallments } from './transaction-duplicate-installments.js';
import { transactionAccountingAmount } from './transaction-foreign-amount.js';

export type DuplicateParty = { name: string | null; document: string | null };
export type DuplicateComparison = {
  likeness: number;
  accountConflict: boolean;
  acceptedNoteMatch: boolean;
  installmentConflict: boolean;
  matchingPurchaseInstallment: boolean;
  descriptionLikeness: number;
  dateDifferenceDays: number;
  timeDifferenceSeconds: number;
  sharedProviderReference: boolean;
  payerMatch: boolean;
  receiverMatch: boolean;
  receiverConflict: boolean;
  counterpartyMatch: boolean;
  counterpartyConflict: boolean;
  lifecycle: boolean;
  cardPayment: boolean;
  first: { payer: DuplicateParty; receiver: DuplicateParty };
  second: { payer: DuplicateParty; receiver: DuplicateParty };
};
export type DuplicateComparable = {
  account_id: string;
  accepted_notes?: string | null;
  merchant_name?: string | null;
  description: string | null;
  occurred_at: string;
  status: string | null;
  raw_json: string;
  amount_in_account_currency_cents: number;
  account_type?: string;
};

export function parseDuplicateRaw(raw: string): Record<string, unknown> {
  try {
    return readRecord(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

function party(raw: Record<string, unknown>, key: 'payer' | 'receiver'): DuplicateParty {
  const data = readRecord(raw['paymentData']);
  const value = data?.[key];
  const record = readRecord(value);
  return {
    name: typeof value === 'string' ? value : readFieldString(record ?? {}, 'name'),
    document: formatPaymentDocumentKey(readPaymentDocument(value)),
  };
}

function normalizeDescription(value: string | null): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/\b(debito|automatico|pagamento|recebido|compra|de|da|do|em|conta)\b/gu, '')
    .replace(/[^a-z0-9]/gu, '');
}

export function compareDuplicateTransactions(
  a: DuplicateComparable,
  b: DuplicateComparable,
  timeZone = 'America/Sao_Paulo',
): DuplicateComparison {
  const accountConflict = a.account_id !== b.account_id;
  const rawA = parseDuplicateRaw(a.raw_json);
  const rawB = parseDuplicateRaw(b.raw_json);
  const installments = compareDuplicateInstallments(rawA, rawB, a.description, b.description);
  const { matchingPurchaseInstallment } = installments;
  const first = { payer: party(rawA, 'payer'), receiver: party(rawA, 'receiver') };
  const second = { payer: party(rawB, 'payer'), receiver: party(rawB, 'receiver') };
  const providerA = readFieldString(rawA, 'providerId');
  const sharedProviderReference =
    providerA !== null && providerA === readFieldString(rawB, 'providerId');
  const nameA = normalizeDescription(a.description);
  const nameB = normalizeDescription(b.description);
  const descriptionLikeness = descriptionSimilarity(nameA, nameB);
  const acceptedNoteMatch =
    !accountConflict &&
    (noteIdentifiesTransaction(a.accepted_notes, b, rawB, second.receiver.name) ||
      noteIdentifiesTransaction(b.accepted_notes, a, rawA, first.receiver.name));
  const dateDifferenceDays =
    Math.abs(
      Date.parse(toLocalDateKey(a.occurred_at, timeZone)) -
        Date.parse(toLocalDateKey(b.occurred_at, timeZone)),
    ) / 86_400_000;
  const payerMatch = Boolean(
    first.payer.document && first.payer.document === second.payer.document,
  );
  const receiverMatch = Boolean(
    first.receiver.document && first.receiver.document === second.receiver.document,
  );
  const receiverConflict = Boolean(
    first.receiver.document && second.receiver.document && !receiverMatch,
  );
  const counterpartyA = counterpartyDocument(a, first);
  const counterpartyB = counterpartyDocument(b, second);
  const counterpartyMatch = Boolean(counterpartyA && counterpartyA === counterpartyB);
  const counterpartyConflict = Boolean(counterpartyA && counterpartyB && !counterpartyMatch);
  const statuses = new Set([a.status, b.status]);
  const lifecycle = statuses.has('PENDING') && statuses.has('POSTED');
  const cardPayment =
    rawA['operationType'] === 'PAGAMENTO_FATURA' && rawB['operationType'] === 'PAGAMENTO_FATURA';
  const supporting =
    Math.max(descriptionLikeness, Number(acceptedNoteMatch)) * 40 +
    Math.max(0, 15 - dateDifferenceDays * 5) +
    Number(counterpartyMatch) * 20 +
    Number(lifecycle) * 15 +
    Number(cardPayment) * 10;
  const likeness = accountConflict
    ? 0
    : duplicateLikeness(
        installments.conflict,
        counterpartyConflict,
        matchingPurchaseInstallment || sharedProviderReference,
        supporting,
      );
  return {
    likeness,
    accountConflict,
    acceptedNoteMatch,
    installmentConflict: installments.conflict,
    matchingPurchaseInstallment,
    descriptionLikeness,
    dateDifferenceDays,
    timeDifferenceSeconds: Math.abs(Date.parse(a.occurred_at) - Date.parse(b.occurred_at)) / 1000,
    sharedProviderReference,
    payerMatch,
    receiverMatch,
    receiverConflict,
    counterpartyMatch,
    counterpartyConflict,
    lifecycle,
    cardPayment,
    first,
    second,
  };
}

function duplicateLikeness(
  installmentConflict: boolean,
  counterpartyConflict: boolean,
  strongIdentity: boolean,
  supporting: number,
): number {
  if (installmentConflict) return 0;
  if (counterpartyConflict) return Math.min(0.49, supporting / 100);
  return strongIdentity ? 0.99 : Math.min(0.95, supporting / 100);
}

function descriptionSimilarity(a: string, b: string): number {
  if (a.length < 5 || b.length < 5) return 0;
  if (a.includes(b) || b.includes(a)) return 1;
  const grams = (value: string): Set<string> =>
    new Set(Array.from({ length: value.length - 2 }, (_, i) => value.slice(i, i + 3)));
  const left = grams(a);
  const right = grams(b);
  let common = 0;
  for (const gram of left) if (right.has(gram)) common += 1;
  return (2 * common) / (left.size + right.size);
}

function counterpartyDocument(
  row: DuplicateComparable,
  parties: DuplicateComparison['first'],
): string | null {
  const accountingAmount = transactionAccountingAmount(
    row.amount_in_account_currency_cents,
    row.account_type,
  );
  if (accountingAmount > 0) return parties.payer.document;
  if (accountingAmount < 0) return parties.receiver.document;
  return null;
}

const GENERIC_IDENTITY_WORDS = new Set(
  'pagamento boleto dda pag tit debito automatico recebido compra conta internet telecom ltda limitada servicos servico mensalidade mensal recorrente casa escola lanche material educacao alimentacao transporte saude lazer outros outro restaurante supermercado transferencia transferencias transfer pix ted doc fornecedor fornecedores assinatura assinaturas subscription transfer payment purchase compras despesas despesa receita receitas recebimento recebimentos pagamento pagamentos fatura faturas cartao credito debitos banco investimento investimentos aplicacao aplicacoes resgate rendimento rendimentos manutencao seguro seguros utilidades internet telefone telefonia telecomunicacoes energia eletrica agua esgoto aluguel condominio combustivel instituto educacional financeiro financeira automaticos janeiro fevereiro marco abril maio junho julho agosto setembro outubro novembro dezembro january february march april may june july august september october november december segunda terca quarta quinta sexta sabado domingo monday tuesday wednesday thursday friday saturday sunday mensalidades referente referencias referencia vencimento vencimentos competencia parcela parcelas parcelamento periodo contrato contratos anual aniversario semana semanal diario diaria mensal bimestral trimestral semestral anualidade pagamento confirmado previsto saldo total valor valores local pessoal familia moradia'.split(
    ' ',
  ),
);

function identityTokens(value: string | null | undefined): string[] {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(
      (token) => token.length >= 4 && /[a-z]/u.test(token) && !GENERIC_IDENTITY_WORDS.has(token),
    );
}

function noteIdentifiesTransaction(
  note: string | null | undefined,
  row: DuplicateComparable,
  raw: Record<string, unknown>,
  receiverName: string | null,
): boolean {
  const tokens = new Set(identityTokens(note));
  if (tokens.size === 0) return false;
  const merchant = readRecord(raw['merchant']) ?? {};
  return [
    row.description,
    row.merchant_name,
    receiverName,
    readFieldString(raw, 'descriptionRaw'),
    readFieldString(merchant, 'businessName'),
    readFieldString(merchant, 'name'),
  ].some((identity) => {
    const matched = identityTokens(identity).filter((token) => tokens.has(token));
    return matched.some((token) => token.length >= 6) || new Set(matched).size >= 2;
  });
}
