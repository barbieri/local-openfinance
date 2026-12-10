import { readFieldString, readRecord, readString } from './money.js';
import { resolveUpstreamMerchantLabel } from './transaction-metadata.js';

export type ResolvedTransactionText = {
  readonly merchantName: string | null;
  readonly description: string | null;
};

/** Merchant object from upstream Open Finance / Pluggy transaction payloads. */
export function readTransactionMerchant(record: Record<string, unknown>): string | null {
  const upstream = resolveUpstreamMerchantLabel(record);
  if (upstream) {
    return upstream;
  }

  const merchant = record['merchant'];
  if (typeof merchant === 'string') {
    return readString(merchant);
  }

  const merchantRecord = readRecord(merchant);
  if (!merchantRecord) {
    return null;
  }

  return readFieldString(merchantRecord, 'name') ?? readFieldString(merchantRecord, 'businessName');
}

export function resolveTransactionMerchantAndDescription(
  record: Record<string, unknown>,
): ResolvedTransactionText {
  const rawDescription = readFieldString(record, 'description');
  const paymentData = readRecord(record['paymentData']);
  const creditCardMetadata = readRecord(record['creditCardMetadata']);

  const rawMerchantName = readTransactionMerchant(record);
  const pixParsed =
    parseSicoobPix(rawDescription) ??
    parseItauPixEnviado(rawDescription, paymentData) ??
    parseItauPixQrCode(rawDescription, paymentData);
  if (pixParsed || rawMerchantName) {
    return {
      merchantName: normalizeMerchantName(
        rawMerchantName && rawMerchantName !== rawDescription
          ? rawMerchantName
          : (pixParsed?.merchantName ?? rawMerchantName),
        creditCardMetadata,
      ),
      description: pixParsed?.description ?? rawDescription,
    };
  }

  const merchantName = normalizeMerchantName(
    readFieldString(paymentData ?? {}, 'receiver') ?? rawDescription,
    creditCardMetadata,
  );

  return {
    merchantName,
    description: rawDescription,
  };
}

function normalizeMerchantName(
  merchantName: string | null,
  creditCardMetadata: Record<string, unknown> | null,
): string | null {
  if (!merchantName) {
    return null;
  }

  if (creditCardMetadata) {
    return stripCreditCardInstallmentSuffix(merchantName, creditCardMetadata) || null;
  }

  return stripTrailingInstallmentPattern(merchantName) || null;
}

/** Strip trailing installment markers such as `01/06` from credit-card descriptions. */
export function stripTrailingInstallmentPattern(text: string): string {
  return text.replace(/0?\d{1,2}\/\d{1,2}\s*$/u, '').trim();
}

/** Only documented Sicoob PIX layouts use |@ as their field boundary. */
function parseSicoobPix(description: string | null): ResolvedTransactionText | null {
  if (!description) return null;
  const parts = description.split('|@');
  const header = parts.shift();
  const outbound = [
    'PIX EMITIDO OUTRA IF - Pagamento Pix',
    'PIX EMITIDO OUTRA IF - Pix enviado',
    'PIX EMITIDO OUTRA IF - MESMA TIT. - Pagamento Pix',
  ].includes(header ?? '');
  const inbound = [
    'PIX RECEBIDO - OUTRA IF - Recebimento Pix',
    'PIX RECEBIDO - OUTRA IF - Pix recebido',
  ].includes(header ?? '');
  if ((!outbound && !inbound) || parts.length === 0) return null;

  const { name, document } = readSicoobCounterparty(parts);
  const merchantName =
    inbound && name && document ? `${name} (${document})` : name || document || null;
  // Field wrapping may split a word, so joining must not invent whitespace.
  const memo = parts.join('').trim();
  return { merchantName, description: memo || description };
}

function readSicoobCounterparty(parts: string[]): { name: string; document: string } {
  const first = parts.shift()?.trim() ?? '';
  const isDocument = (text: string) =>
    /^(?:[\d*]{3}\.[\d*]{3}\.[\d*]{3}-[\d*]{2}|[\d*]{2}\.[\d*]{3}\.[\d*]{3}[ /][\d*]{4}-[\d*]{2}|\d{11}|\d{14})$/u.test(
      text,
    );
  const name = isDocument(first) ? '' : first;
  const document = isDocument(first)
    ? first
    : isDocument(parts[0]?.trim() ?? '')
      ? (parts.shift()?.trim() ?? '')
      : '';
  return { name, document };
}

/** Itau outbound PIX: merchant follows the prefix and is also present in paymentData.receiver. */
function parseItauPixEnviado(
  description: string | null,
  paymentData: Record<string, unknown> | null,
): ResolvedTransactionText | null {
  if (!description?.startsWith('Pix enviado')) {
    return null;
  }

  const receiver = readFieldString(paymentData ?? {}, 'receiver');
  const suffix = description.replace(/^Pix enviado\s*/i, '').trim();

  return {
    merchantName: receiver ?? (suffix || null),
    description,
  };
}

/** Itau PIX QR code payment: merchant name follows the prefix; receiver may be absent. */
function parseItauPixQrCode(
  description: string | null,
  paymentData: Record<string, unknown> | null,
): ResolvedTransactionText | null {
  const prefix = 'Pagamento de Pix QR Code';
  if (!description?.startsWith(prefix)) {
    return null;
  }

  const fromDescription = description.slice(prefix.length).trim();
  const merchantName = fromDescription || readFieldString(paymentData ?? {}, 'receiver');

  return {
    merchantName: merchantName ?? null,
    description,
  };
}

function installmentRegexSegment(value: number): string {
  if (value >= 10) {
    return String(value);
  }
  return `0?${value}`;
}

export function stripCreditCardInstallmentSuffix(
  text: string,
  metadata: Record<string, unknown>,
): string {
  const installmentNumber = readInteger(metadata['installmentNumber']);
  const totalInstallments = readInteger(metadata['totalInstallments']);
  if (installmentNumber === null || totalInstallments === null) {
    return text;
  }

  const pattern = new RegExp(
    `\\s*${installmentRegexSegment(installmentNumber)}/${installmentRegexSegment(totalInstallments)}\\s*$`,
  );
  return text.replace(pattern, '').trim();
}

export function parseCreditCardInstallmentMetadata(rawJson: string | Record<string, unknown>): {
  readonly installmentNumber: number | null;
  readonly totalInstallments: number | null;
} {
  const record =
    typeof rawJson === 'string'
      ? (readRecord(JSON.parse(rawJson)) ?? {})
      : (readRecord(rawJson) ?? {});
  const metadata = readRecord(record['creditCardMetadata']);

  return {
    installmentNumber: readInteger(metadata?.['installmentNumber']),
    totalInstallments: readInteger(metadata?.['totalInstallments']),
  };
}

function readInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}
