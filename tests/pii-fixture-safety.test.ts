import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const TEXTBOOK_CPFS = new Set(['39053344705', '52998224725']);
const PUBLIC_OR_TEXTBOOK_CNPJS = new Set([
  '00000000000191', // Banco do Brasil textbook fixture
  '11222333000181', // Textbook placeholder CNPJ
  '11444777000161', // Textbook placeholder CNPJ
  '60701190000104', // Itaú Unibanco S.A. public issuer CNPJ
  '73042962000420', // Disney public merchant CNPJ
]);
const SYNTHETIC_MASKED_CPFS = new Set([
  '000.000',
  '111.111',
  '111.222',
  '123.456',
  '222.333',
  '654.321',
  '999.999',
]);
const SYNTHETIC_CARD_LAST4 = new Set([
  '0000',
  '0001',
  '1111',
  '1234',
  '2222',
  '4242',
  '4321',
  '5678',
  '9999',
]);

const SKIPPED_PATH =
  /^(?:\.agents\/|pnpm-lock\.yaml$|src\/data\/mcc-codes)|\.(?:png|jpe?g|webp|ico|woff2?|ttf|pdf)$/iu;

function isValidCpf(digits: string): boolean {
  if (digits.length !== 11 || /^(\d)\1{10}$/u.test(digits)) return false;
  const nums = [...digits].map(Number);
  const check = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i += 1) sum += (nums[i] ?? 0) * (len + 1 - i);
    const rem = (sum * 10) % 11;
    return rem === 10 ? 0 : rem;
  };
  return check(9) === nums[9] && check(10) === nums[10];
}

function isValidCnpj(digits: string): boolean {
  if (digits.length !== 14 || /^(\d)\1{13}$/u.test(digits)) return false;
  const nums = [...digits].map(Number);
  const check = (len: number) => {
    let sum = 0;
    let weight = len - 7;
    for (let i = 0; i < len; i += 1) {
      sum += (nums[i] ?? 0) * weight;
      weight = weight <= 2 ? 9 : weight - 1;
    }
    const rem = sum % 11;
    return rem < 2 ? 0 : 11 - rem;
  };
  return check(12) === nums[12] && check(13) === nums[13];
}

function isValidItauAccount(branch: string, account: string, dac: string): boolean {
  const digits = `${branch}${account}`.replace(/\D/gu, '').slice(-9);
  if (digits.length !== 9) return false;
  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    let product = Number(digits[i]) * (i % 2 === 0 ? 2 : 1);
    if (product > 9) product = Math.floor(product / 10) + (product % 10);
    sum += product;
  }
  const rem = sum % 10;
  return (rem === 0 ? 0 : 10 - rem) === Number(dac);
}

function scanDocumentMatches(
  file: string,
  text: string,
  pattern: RegExp,
  label: string,
  isValid: (digits: string) => boolean,
  allowed: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const digits = (match[1] ?? match[2] ?? match[0]).replace(/\D/gu, '');
    if (isValid(digits) && !allowed.has(digits)) {
      violations.push(`${file}: mathematically valid ${label} (${match[0]})`);
    }
  }
  return violations;
}

function scanPatternMatches(
  file: string,
  text: string,
  pattern: RegExp,
  describeViolation: (match: RegExpExecArray) => string | null,
): string[] {
  const violations: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const message = describeViolation(match);
    if (message) violations.push(`${file}: ${message}`);
  }
  return violations;
}

function scanTextForPiiOrSecrets(file: string, text: string): string[] {
  return [
    ...scanDocumentMatches(
      file,
      text,
      /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\bcpf:(\d{11})\b|(?:\bcpf["']?\s*[:=]\s*["']|\btype["']?\s*:\s*["']CPF["'][^}]{0,40}\bvalue["']?\s*:\s*["'])(\d{11})["']/giu,
      'CPF',
      isValidCpf,
      TEXTBOOK_CPFS,
    ),
    ...scanDocumentMatches(
      file,
      text,
      /\b\d{2}\.\d{3}\.\d{3}[ /]\d{4}-\d{2}\b|\bcnpj:(\d{14})\b|(?:\bcnpj["']?\s*[:=]\s*["']|\btype["']?\s*:\s*["']CNPJ["'][^}]{0,40}\bvalue["']?\s*:\s*["'])(\d{14})["']/giu,
      'CNPJ',
      isValidCnpj,
      PUBLIC_OR_TEXTBOOK_CNPJS,
    ),
    ...scanPatternMatches(file, text, /\b341\/(\d{4})\/(\d{5,12})-(\d)\b/gu, (match) =>
      isValidItauAccount(match[1] ?? '', match[2] ?? '', match[3] ?? '')
        ? `valid Itaú Mod-10 DAC bank account (${match[0]})`
        : null,
    ),
    ...scanPatternMatches(file, text, /\*{3}\.(\d{3}\.\d{3})-\*{2}/gu, (match) =>
      SYNTHETIC_MASKED_CPFS.has(match[1] ?? '') ? null : `non-synthetic masked CPF (${match[0]})`,
    ),
    ...scanPatternMatches(
      file,
      text,
      /(?:\*{4,}|cardNumber["']?\s*[:=]\s*["'])(\d{4})\b/gu,
      (match) =>
        SYNTHETIC_CARD_LAST4.has(match[1] ?? '') ? null : `non-synthetic card last-4 (${match[0]})`,
    ),
    ...scanPatternMatches(
      file,
      text,
      /(?:\/home\/[a-zA-Z0-9._-]+\/|\/Users\/[a-zA-Z0-9._-]+\/|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-(?:ant|proj)-[A-Za-z0-9_-]{20,}|gh[po]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{10,})/gu,
      (match) => `secret or local home path (${match[0]})`,
    ),
  ];
}

describe('repository PII and secret fixture safety', () => {
  it('flags valid Brazilian identifiers, non-synthetic masks, secrets, and local home paths', () => {
    const syntheticValidCpf = `${['100', '000', '000'].join('.')}-19`;
    const syntheticValidCnpj = `${['10', '000', '000'].join('.')}/0001-45`;
    const syntheticValidItau = ['341', '0001', '00011111-0'].join('/');
    const syntheticMaskedCpf = ['***', '482', '917-**'].join('.');
    const syntheticCard = ['****', '8419'].join('');
    const syntheticKey = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
    const syntheticHome = ['', 'home', 'alice', 'project'].join('/');

    expect(
      scanTextForPiiOrSecrets(
        'fixture.ts',
        [
          syntheticValidCpf,
          syntheticValidCnpj,
          syntheticValidItau,
          syntheticMaskedCpf,
          syntheticCard,
          syntheticKey,
          syntheticHome,
        ].join('\n'),
      ),
    ).toHaveLength(7);

    expect(
      scanTextForPiiOrSecrets(
        'fixture.ts',
        [
          '123.456.789-01',
          '12.345.678/0001-99',
          '341/1234/56789-0',
          '***.123.456-**',
          '************1234',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  it('contains no real CPFs, CNPJs, valid Itaú accounts, real card masks, secrets, or local paths', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter((file) => file.length > 0 && !SKIPPED_PATH.test(file));

    const violations = files.flatMap((file) =>
      scanTextForPiiOrSecrets(file, readFileSync(file, 'utf8')),
    );
    expect(violations).toEqual([]);
  });
});
