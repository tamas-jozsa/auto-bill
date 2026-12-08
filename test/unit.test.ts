import { describe, expect, it } from 'vitest';
import { normalizeExtraction, parseModelOutput } from '../src/extract';
import { formatMoney, minorToInput, parseAmount } from '../src/money';
import { utilityLineDescription } from '../src/statements';
import { daysUntil, isDate, isMonth, normalizeContract, safeReturn, senderAllowed } from '../src/util';

describe('parseAmount', () => {
  it.each([
    ['18,10', 1810],
    ['18.10', 1810],
    ['18,1', 1810],
    ['1 234,56', 123456],
    ['1.234,56', 123456],
    ['1,234.56', 123456],
    ['1.234', 123400],
    ['12 345 Ft', 1234500],
    ['€ 850', 85000],
    ['-120', -12000],
    ['-0,5', -50],
    ['0', 0],
  ])('%s -> %d', (input, expected) => expect(parseAmount(input)).toBe(expected));

  it.each(['', '   ', 'abc', '1-2', '1,2,3.4.5x', '1.2.3,4,5'])('rejects %j', (input) => expect(parseAmount(input)).toBeNull());
});

describe('money formatting', () => {
  it('round-trips through the edit input', () => {
    for (const v of [0, 5, 1810, -12000, 123456]) expect(parseAmount(minorToInput(v))).toBe(v);
  });
  it('formats currencies', () => {
    expect(formatMoney(1810, 'EUR')).toMatch(/18,10/);
    expect(formatMoney(null, 'EUR')).toBe('—');
  });
  it('uses whole forints for HUF', () => {
    expect(minorToInput(867900, 'HUF')).toBe('8679');
    expect(minorToInput(867950, 'HUF')).toBe('8680');
    expect(minorToInput(867900, 'EUR')).toBe('8679.00');
    expect(parseAmount('8679', 'HUF')).toBe(867900);
    expect(parseAmount('8679,40', 'HUF')).toBe(867900);
    expect(parseAmount('8.679', 'HUF')).toBe(867900);
    expect(parseAmount('-120,5', 'EUR')).toBe(-12050);
    expect(formatMoney(867950, 'HUF')).not.toMatch(/,/);
  });
});

describe('senderAllowed', () => {
  const list = 'me@gmail.com, @epal.pt';
  it('matches exact addresses case-insensitively', () => expect(senderAllowed(list, ['Me@Gmail.com'])).toBe(true));
  it('matches domains', () => expect(senderAllowed(list, [null, 'faturas@epal.pt'])).toBe(true));
  it('does not match subdomain tricks', () => expect(senderAllowed(list, ['x@evil-epal.pt', 'me@gmail.com.evil.io'])).toBe(false));
  it('ignores +tag sub-addressing (Gmail auto-forward)', () =>
    expect(senderAllowed(list, ['me+caf_=bills=tamasjozsa.net@gmail.com', 'faturas@other.pt'])).toBe(true));
  it('rejects everything when empty', () => expect(senderAllowed('', ['me@gmail.com'])).toBe(false));
});

describe('validators', () => {
  it('normalizes contract numbers', () => expect(normalizeContract(' 42 0032 1556 ')).toBe('4200321556'));
  it('checks dates', () => {
    expect(isDate('2025-10-02')).toBe(true);
    expect(isDate('2025-02-30')).toBe(false);
    expect(isDate('02.10.2025')).toBe(false);
  });
  it('checks months', () => {
    expect(isMonth('2026-11')).toBe(true);
    expect(isMonth('2026-13')).toBe(false);
  });
});

describe('extraction', () => {
  it('parses object and string model output', () => {
    expect(parseModelOutput({ response: { a: 1 } })).toEqual({ a: 1 });
    expect(parseModelOutput({ response: 'Sure!\n```json\n{"a": 2}\n```' })).toEqual({ a: 2 });
    expect(() => parseModelOutput({ response: 'no json here' })).toThrow();
  });

  it('normalizes the EPAL sample', () => {
    const r = normalizeExtraction({
      contract_number: '30123372',
      utility_type: 'Water',
      provider: 'EPAL',
      invoice_number: 'FT 20250/02287288',
      amount: 18.1,
      currency: 'eur',
      issue_date: '2025.09.11',
      due_date: '2025-10-02',
      period_start: '2025-08-11',
      period_end: '2025-09-10',
      notes: null,
    });
    expect(r).toEqual({
      contract_number: '30123372',
      utility_type: 'water',
      provider: 'EPAL',
      invoice_number: 'FT 20250/02287288',
      amount: 1810,
      currency: 'EUR',
      issue_date: '2025-09-11',
      due_date: '2025-10-02',
      period_start: '2025-08-11',
      period_end: '2025-09-10',
      notes: null,
    });
  });

  it('drops garbage instead of throwing', () => {
    const r = normalizeExtraction({ utility_type: 'plasma', amount: 'lots', due_date: 'tomorrow', currency: 'euros', contract_number: 42 });
    expect(r.utility_type).toBe('other');
    expect(r.amount).toBeNull();
    expect(r.due_date).toBeNull();
    expect(r.currency).toBeNull();
    expect(r.contract_number).toBe('42');
    expect(normalizeExtraction(null).utility_type).toBe('other');
  });

  it('keeps credits negative', () => expect(normalizeExtraction({ amount: -2500.5 }).amount).toBe(-250050));
});

describe('utilityLineDescription', () => {
  it('uses period when present, else invoice number', () => {
    expect(
      utilityLineDescription({ utility_type: 'water', provider: 'EPAL', period_start: '2025-08-11', period_end: '2025-09-10', invoice_number: 'X' }),
    ).toBe('Víz · EPAL · 2025-08-11 – 2025-09-10');
    expect(utilityLineDescription({ utility_type: 'gas', provider: null, period_start: null, period_end: null, invoice_number: '123' })).toBe(
      'Gáz · #123',
    );
  });
});

describe('email-only bills', async () => {
  const { emailBodyText, invoiceLinks } = await import('../src/intake');
  const { normalizeExtraction } = await import('../src/extract');
  const body = `Számla összege: 6056 Ft\n\n https://zafirportal.hu/e-invoice/31a4c40d-1eb1-457d-8bb7-26be58f9b615\n\nA portál elérhetősége: https://zafirportal.hu`;
  it('keeps invoice links, drops bare portal links', () =>
    expect(invoiceLinks(body)).toEqual(['https://zafirportal.hu/e-invoice/31a4c40d-1eb1-457d-8bb7-26be58f9b615']));
  it('falls back to stripped HTML', () =>
    expect(emailBodyText({ html: '<p>Összeg: <b>6056&nbsp;Ft</b></p><a href="https://x.hu/inv/1">link</a>' })).toContain('6056 Ft'));
  it('decodes HTML entities in HTML-only emails', () => {
    const html =
      '<p>Azonos&iacute;t&oacute;: <strong>124218&nbsp;</strong></p><p>Sz&aacute;mla &ouml;sszege: <strong>11133&nbsp;</strong>Ft &Ouml;nnek, Vízmű, megőrz&eacute;s &#337; &#x171; &amp;oacute; &bogus;</p>';
    const t = emailBodyText({ html });
    expect(t).toContain('Azonosító: 124218');
    expect(t).toContain('Számla összege: 11133 Ft Önnek, Vízmű, megőrzés ő ű &oacute; &bogus;');
  });
  it('decodes Hungarian double-acute entities', async () => {
    const { decodeEntities } = await import('../src/intake');
    expect(decodeEntities('&odblac;&Odblac;&udblac;&Udblac;')).toBe('őŐűŰ');
  });
  it('fixes thousands separators read as decimals', () => {
    const amt = (v: unknown) => normalizeExtraction({ amount: v }).amount;
    expect([amt(8.679), amt(-5.919), amt(10.861), amt(18.1), amt(18.10), amt(6056), amt(0.5)]).toEqual([867900, -591900, 1086100, 1810, 1810, 605600, 50]);
    expect([amt('8.679'), amt('8 679'), amt('1.234.567'), amt('1.234,56'), amt('1,234.56'), amt('18,10'), amt('11133 Ft')]).toEqual([
      867900, 867900, 123456700, 123456, 123456, 1810, 1113300,
    ]);
  });
  it('only accepts HUF and EUR', () => {
    expect(['huf', '€', 'Ft', 'USD', 'GBP'].map((c) => normalizeExtraction({ currency: c }).currency)).toEqual(['HUF', 'EUR', 'HUF', null, null]);
  });
  it('rounds HUF to whole forints', () => {
    expect(normalizeExtraction({ amount: 8679.4, currency: 'HUF' }).amount).toBe(867900);
    expect(normalizeExtraction({ amount: 18.1, currency: 'EUR' }).amount).toBe(1810);
  });
  it('normalizes Hungarian dates and Ft', () => {
    const f = normalizeExtraction({ due_date: '2026.06.15.', currency: 'Ft', amount: 6056 });
    expect([f.due_date, f.currency, f.amount]).toEqual(['2026-06-15', 'HUF', 605600]);
  });
});

describe('AI output clean-up', async () => {
  const { repairFromSource, contractFromText, knownContractsInText } = await import('../src/intake');
  const src = 'Debreceni Vízmű Zártkörűen Működő Részvénytársaság\nÜdvözlettel, Debreceni Vízmű Zrt.';
  it('restores accents garbled by the model', () => {
    expect(repairFromSource('Debreceni Vízmù Zrt.', src)).toBe('Debreceni Vízmű Zrt.');
    expect(repairFromSource('Debreceni Vízmù Zártkörüen Müködő Részvénytársaság', src)).toBe('Debreceni Vízmű Zártkörűen Működő Részvénytársaság');
    expect(repairFromSource('EPAL', src)).toBe('EPAL');
    expect(repairFromSource(null, src)).toBeNull();
  });
  it('reads labelled contract numbers, not invoice numbers', () => {
    expect(contractFromText('Tisztelt X!\n2026.12.02. -én 124218 azonosítójú helyére\nAzonosító: 124218 4026 Debrecen\nSzámla sorszáma: 15857315-2026-11')).toBe('124218');
    expect(contractFromText('Szerződéses folyószámla azonosító: 442420\nSzámla sorszáma: 15869968-2026-11')).toBe('442420');
    expect(contractFromText('Számla sorszáma: 15869968-2026-11\nÖsszeg: 100 Ft')).toBeNull();
  });
  it('cuts a label glued onto the contract number', () =>
    expect(contractFromText('Hibabejelentés: +36 80 210 310Felhasználó azonosító száma: 23091997Felhasználó neve: X')).toBe('23091997'));
  it('finds registered contract numbers as whole tokens', () => {
    const t = 'a 572210 azonosítójú szerződésére, számla 15867576-2026-11';
    expect(knownContractsInText(t, ['572210', '124218', '2026', '8002851/001'])).toEqual(['572210']);
    expect(knownContractsInText('ref 15722101', ['572210'])).toEqual([]);
    expect(knownContractsInText('Conta 8002851/001', ['8002851/001'])).toEqual(['8002851/001']);
  });
});

describe('negative bills carry forward as credit', async () => {
  const { computeCharges, creditNote } = await import('../src/statements');
  const row = (amount: number, key = 'c:1', locked = false, lineAmount = amount) => ({ key, amount, lineAmount, locked });
  const charges = (rows: ReturnType<typeof row>[]) => computeCharges(rows).map((r) => r.charge);
  it('charges 0 for a credit and deducts it from the next bill', () => expect(charges([row(-3000), row(6056)])).toEqual([0, 3056]));
  it('spreads a large credit over several bills', () => expect(charges([row(-10000), row(6000), row(6000), row(6000)])).toEqual([0, 0, 2000, 6000]));
  it('keeps credits per account', () => expect(charges([row(-3000, 'c:1'), row(5000, 'c:2'), row(5000, 'c:1')])).toEqual([0, 5000, 2000]));
  it('never changes sent statements but still tracks their credit', () =>
    expect(charges([row(-3000, 'c:1', true, 0), row(5000)])).toEqual([0, 2000]));
  it('treats an old refunded credit as settled', () => expect(charges([row(-3000, 'c:1', true, -3000), row(5000)])).toEqual([-3000, 5000]));
  it('explains the deduction', () => {
    expect(creditNote(-300000, 0, 0, 'HUF')).toContain('jóváírás');
    expect(creditNote(605600, 305600, 300000, 'HUF')).toContain('levonva');
    expect(creditNote(605600, 605600, 0, 'HUF')).toBe('');
  });
});

describe('automatic monthly statements', async () => {
  const { autoDue, nextAutoRun, initialAutoLastMonth } = await import('../src/statements');
  const d = (iso: string) => new Date(`${iso}T06:00:00Z`);
  it('is off without a day', () => expect(autoDue({ auto_day: null, auto_last_month: null }, d('2026-11-10'))).toBe(false));
  it('waits for the day', () => expect(autoDue({ auto_day: 15, auto_last_month: null }, d('2026-11-14'))).toBe(false));
  it('runs on the day', () => expect(autoDue({ auto_day: 15, auto_last_month: '2026-10' }, d('2026-11-15'))).toBe(true));
  it('catches up a missed day', () => expect(autoDue({ auto_day: 15, auto_last_month: '2026-10' }, d('2026-11-17'))).toBe(true));
  it('runs once a month', () => expect(autoDue({ auto_day: 15, auto_last_month: '2026-11' }, d('2026-11-20'))).toBe(false));
  it('enabling after the day starts next month', () => {
    const last = initialAutoLastMonth(10, d('2026-11-25'), null);
    expect(last).toBe('2026-11');
    expect(autoDue({ auto_day: 10, auto_last_month: last }, d('2026-11-26'))).toBe(false);
    expect(nextAutoRun({ auto_day: 10, auto_last_month: last }, d('2026-11-25'))).toBe('2026-12-10');
  });
  it('enabling before the day runs this month', () => {
    const last = initialAutoLastMonth(28, d('2026-11-25'), '2026-10');
    expect(last).toBe(null);
    expect(nextAutoRun({ auto_day: 28, auto_last_month: last }, d('2026-11-25'))).toBe('2026-11-28');
  });
  it('rolls over the year', () => expect(nextAutoRun({ auto_day: 5, auto_last_month: '2026-12' }, d('2026-12-20'))).toBe('2027-01-05'));
});

describe('safeReturn', () => {
  it.each([
    ['/admin/bills?status=all&location=2', '/admin/bills?status=all&location=2'],
    ['/admin/bills?status=all&ok=x&err=y', '/admin/bills?status=all'],
    ['/admin/locations/3', '/admin/locations/3'],
    ['/admin', '/admin'],
    ['/statements/12', '/statements/12'],
  ])('keeps %s', (raw, want) => expect(safeReturn(raw)).toBe(want));
  it.each(['', 'https://evil.example/admin', '//evil.example/admin', '/\\evil.example', '/admin/bills/5', '/admin/bills/5?return=x', '/admin/bills/new', '/me', '/files/bills/1/pdf', 'admin/bills'])(
    'rejects %s',
    (raw) => expect(safeReturn(raw)).toBeNull(),
  );
});

describe('daysUntil', () => {
  const now = new Date('2026-12-08T22:30:00Z');
  it.each([
    ['2026-12-08', 0],
    ['2026-12-09', 1],
    ['2026-12-10', 2],
    ['2027-01-10', 33],
    ['2026-12-01', -7],
  ])('%s -> %i', (d, n) => expect(daysUntil(d, now)).toBe(n));
});
