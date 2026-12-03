import PostalMime from 'postal-mime';
import { all, first, getContractByNumber } from './db';
import { extractFields, pdfToText, type Extracted } from './extract';
import { normalizeContract, senderAllowed } from './util';

export interface IngestInput {
  bytes: ArrayBuffer;
  filename: string;
  source: 'email' | 'upload';
  rawEmailKey?: string | null;
  emailFrom?: string | null;
  emailSubject?: string | null;
}

/** Store a bill PDF, extract fields with AI and create a `pending_review` bill. Returns the bill id. */
export async function ingestPdf(env: Env, input: IngestInput): Promise<number> {
  const pdfKey = `bills/${crypto.randomUUID()}.pdf`;
  await env.FILES.put(pdfKey, input.bytes, {
    httpMetadata: { contentType: 'application/pdf' },
    customMetadata: { filename: input.filename.slice(0, 200) },
  });

  let fields: Extracted | null = null;
  let extraction: string;
  try {
    const text = await pdfToText(env, input.filename, input.bytes);
    if (text.replace(/\s/g, '').length < 50) throw new Error('A PDF-ben nincs olvasható szöveg (szkennelt kép?)');
    const result = await extractFields(env, text);
    fields = await refineFields(env.DB, result.fields, text);
    extraction = JSON.stringify({ model: env.AI_MODEL, raw: result.raw });
  } catch (err) {
    extraction = JSON.stringify({ model: env.AI_MODEL, error: String(err) });
    console.error('extraction failed', input.filename, err);
  }

  return insertBill(env.DB, {
    source: input.source,
    fields,
    pdfKey,
    rawEmailKey: input.rawEmailKey ?? null,
    emailFrom: input.emailFrom ?? null,
    emailSubject: input.emailSubject ?? null,
    extraction,
    notes: fields ? fields.notes : 'Az automatikus adatkinyerés nem sikerült — töltse ki a mezőket kézzel.',
  });
}

/** Re-run extraction on an existing bill and overwrite its fields (keeps status pending_review). */
export async function reextractBill(env: Env, bill: { id: number; pdf_key: string | null; raw_email_key: string | null }): Promise<void> {
  let text: string;
  let notesExtra: string[] = [];
  if (bill.pdf_key) {
    const obj = await env.FILES.get(bill.pdf_key);
    if (!obj) throw new Error('PDF not found in R2');
    text = await pdfToText(env, obj.customMetadata?.filename ?? 'bill.pdf', await obj.arrayBuffer());
  } else if (bill.raw_email_key) {
    const email = await readStoredEmail(env, bill.raw_email_key);
    if (!email) throw new Error('Az eredeti e-mail nem található');
    text = emailPrompt(email);
    notesExtra = emailNotes(email);
  } else {
    throw new Error('Nincs PDF vagy e-mail, amiből adatot lehetne kinyerni');
  }
  const result = await extractFields(env, text);
  const raw = result.raw;
  const fields = await refineFields(env.DB, result.fields, text);
  fields.notes = [fields.notes, ...notesExtra].filter(Boolean).join('\n') || null;
  const loc = await resolveLocation(env.DB, fields);
  await env.DB.prepare(
    `UPDATE bills SET contract_number = ?, utility_type = ?, provider = ?, invoice_number = ?, amount = ?,
       currency = ?, issue_date = ?, due_date = ?, period_start = ?, period_end = ?, notes = ?,
       location_id = COALESCE(?, location_id), extraction = ?, status = 'pending_review', updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(
      fields.contract_number,
      loc.utilityType ?? fields.utility_type,
      fields.provider,
      fields.invoice_number,
      fields.amount,
      fields.currency,
      fields.issue_date,
      fields.due_date,
      fields.period_start,
      fields.period_end,
      fields.notes,
      loc.locationId,
      JSON.stringify({ model: env.AI_MODEL, raw }),
      bill.id,
    )
    .run();
}

// --- deterministic clean-up of AI output -----------------------------------------

/** Lower-case, accent-free version of one character (keeps string length 1:1). */
const foldChar = (ch: string) => (ch.normalize('NFD')[0] ?? ch).toLowerCase();
const fold = (s: string) => Array.from(s, foldChar).join('');

/**
 * The model sometimes garbles accents in its output (e.g. "Vízmű" -> "Vízmù").
 * If the value appears in the source text ignoring accents, return the source spelling.
 */
export function repairFromSource(value: string | null, source: string): string | null {
  if (!value) return value;
  const chars = Array.from(source);
  const hay = chars.map(foldChar).join('');
  const i = hay.indexOf(fold(value));
  if (i < 0) return value;
  const start = Array.from(hay.slice(0, i)).length;
  return chars.slice(start, start + Array.from(value).length).join('');
}

const CONTRACT_LABEL =
  /(?:azonosító(?:\s*szám(?:a)?)?|azonosítószám|szerződés(?:es)?\s*szám(?:a)?|szerződésszám|ügyfélszám|ügyfélazonosító|vevőkód|felhasználói\s*szám|c[oó]digo\s+de\s+cliente|n\.?º\s+de\s+conta|customer\s+(?:number|id|no\.?)|account\s+(?:number|no\.?))\s*[:#]?\s*([A-Z0-9][A-Z0-9./-]{3,30}[A-Z0-9])/i;

/** A labelled customer/contract identifier in the text, if there is an obvious one. */
export function contractFromText(text: string): string | null {
  for (const line of text.split('\n')) {
    if (/sorsz[aá]m|invoice|fatura|sz[aá]mlasz[aá]m/i.test(line)) continue;
    const m = CONTRACT_LABEL.exec(line);
    // PDF text often glues the next label on: "23091997Felhasználó neve" -> "23091997".
    const token = m?.[1]?.replace(/(?<=\d)[A-Z]?[a-z].*$/, '');
    if (token && /\d{4,}/.test(token)) return normalizeContract(token);
  }
  return null;
}

/** Registered contract numbers that appear in the text as a whole token. */
export function knownContractsInText(text: string, numbers: string[]): string[] {
  const hay = text.toUpperCase();
  return numbers.filter((n) => {
    if (n.replace(/[^0-9]/g, '').length < 5) return false; // too short to be a safe match
    const esc = n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    return new RegExp(`(?<![A-Z0-9])${esc}(?![A-Z0-9])`).test(hay);
  });
}

/** Fix up the model's output with what can be read straight from the source text. */
export async function refineFields(db: D1Database, f: Extracted, text: string): Promise<Extracted> {
  const out = { ...f, provider: repairFromSource(f.provider, text) };
  if (!out.contract_number) out.contract_number = contractFromText(text);
  if (!out.contract_number || !(await getContractByNumber(db, out.contract_number))) {
    const numbers = (await all<{ contract_number: string }>(db, 'SELECT contract_number FROM contracts')).map((r) => r.contract_number);
    const hits = knownContractsInText(text, numbers);
    if (hits.length === 1) out.contract_number = hits[0]!;
  }
  return out;
}

async function resolveLocation(db: D1Database, fields: Extracted | null) {
  if (!fields?.contract_number) return { locationId: null, utilityType: null };
  const contract = await getContractByNumber(db, fields.contract_number);
  return { locationId: contract?.location_id ?? null, utilityType: contract?.utility_type ?? null };
}

async function insertBill(
  db: D1Database,
  b: {
    source: 'email' | 'upload';
    fields: Extracted | null;
    pdfKey: string | null;
    rawEmailKey: string | null;
    emailFrom: string | null;
    emailSubject: string | null;
    extraction: string | null;
    notes: string | null;
  },
): Promise<number> {
  const f = b.fields;
  const loc = await resolveLocation(db, f);

  let status = 'pending_review';
  if (f?.contract_number && f.invoice_number) {
    const dup = await first(
      db,
      "SELECT id FROM bills WHERE contract_number = ? AND invoice_number = ? AND status != 'duplicate' LIMIT 1",
      f.contract_number,
      f.invoice_number,
    );
    if (dup) status = 'duplicate';
  }

  const row = await db
    .prepare(
      `INSERT INTO bills (status, source, location_id, contract_number, utility_type, provider, invoice_number, amount,
         currency, issue_date, due_date, period_start, period_end, notes, pdf_key, raw_email_key, email_from,
         email_subject, extraction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      status,
      b.source,
      loc.locationId,
      f?.contract_number ?? null,
      loc.utilityType ?? f?.utility_type ?? 'other',
      f?.provider ?? null,
      f?.invoice_number ?? null,
      f?.amount ?? null,
      f?.currency ?? null,
      f?.issue_date ?? null,
      f?.due_date ?? null,
      f?.period_start ?? null,
      f?.period_end ?? null,
      b.notes,
      b.pdfKey,
      b.rawEmailKey,
      b.emailFrom,
      b.emailSubject,
      b.extraction,
    )
    .first<{ id: number }>();
  if (!row) throw new Error('bill insert failed');
  return row.id;
}

export interface EmailContent {
  from: string | null;
  subject: string | null;
  text: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", shy: '', ensp: ' ', emsp: ' ', thinsp: ' ',
  ndash: '–', mdash: '–', hellip: '…', laquo: '«', raquo: '»', bdquo: '„', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', sbquo: '‚', euro: '€', copy: '©', reg: '®', trade: '™', deg: '°', middot: '·',
  bull: '•', times: '×', szlig: 'ß', aelig: 'æ', AElig: 'Æ', oslash: 'ø', Oslash: 'Ø', eth: 'ð', thorn: 'þ',
};
// Accented letters: &aacute; &Ouml; &odblac; ... = base letter + combining mark.
const MARKS: Record<string, string> = {
  acute: '\u0301', grave: '\u0300', circ: '\u0302', uml: '\u0308', tilde: '\u0303',
  ring: '\u030a', cedil: '\u0327', dblac: '\u030b', caron: '\u030c',
};

/** Decodes HTML character references (named, &#123; and &#x7b;). Unknown names are left as-is. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? (code === 160 ? ' ' : String.fromCodePoint(code)) : m;
    }
    if (ref in NAMED_ENTITIES) return NAMED_ENTITIES[ref]!;
    const accent = /^([a-z])(acute|grave|circ|uml|tilde|ring|cedil|dblac|caron)$/i.exec(ref);
    if (accent) {
      const ch = (accent[1]! + MARKS[accent[2]!.toLowerCase()]!).normalize('NFC');
      if (ch.length === 1) return ch;
    }
    return m;
  });
}

/** Plain text of an email; falls back to stripping the HTML part. */
export function emailBodyText(parsed: { text?: string; html?: string }): string {
  if (parsed.text?.trim()) return parsed.text.trim();
  const stripped = (parsed.html ?? '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>/gi, ' $1 ')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(stripped)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Links that look like a specific invoice (not just a portal home page). */
export function invoiceLinks(text: string): string[] {
  const urls = [...new Set(text.match(/https:\/\/[^\s<>"')\]]+/g) ?? [])].map((u) => u.replace(/[.,;]+$/, ''));
  return urls.filter((u) => {
    try {
      const url = new URL(u);
      return url.pathname.length > 1 && !/unsubscribe|leiratkoz|privacy|adatvedelem|facebook|instagram|google\.com/i.test(u);
    } catch {
      return false;
    }
  }).slice(0, 3);
}

const emailPrompt = (e: EmailContent) =>
  `This is an e-mail notification about a bill (there is no PDF attached).\nFrom: ${e.from ?? ''}\nSubject: ${e.subject ?? ''}\n\n${e.text}`;

const emailNotes = (e: EmailContent) => {
  const links = invoiceLinks(e.text);
  return ['Nem volt PDF csatolva — az adatok az e-mail szövegéből származnak.', ...links.map((l) => `Számla linkje: ${l}`)];
};

export async function readStoredEmail(env: Env, key: string): Promise<EmailContent | null> {
  const obj = await env.FILES.get(key);
  if (!obj) return null;
  const parsed = await PostalMime.parse(await obj.arrayBuffer());
  const from = parsed.from && 'address' in parsed.from ? (parsed.from.address ?? null) : null;
  return { from, subject: parsed.subject ?? null, text: emailBodyText(parsed) };
}

/** Create a bill from an e-mail that has no PDF, extracting fields from the e-mail text. */
async function ingestEmailText(env: Env, e: EmailContent, rawEmailKey: string): Promise<number> {
  let fields: Extracted | null = null;
  let extraction: string | null = null;
  if (e.text.replace(/\s/g, '').length >= 50) {
    try {
      const result = await extractFields(env, emailPrompt(e));
      fields = await refineFields(env.DB, result.fields, emailPrompt(e));
      extraction = JSON.stringify({ model: env.AI_MODEL, source: 'email-text', raw: result.raw });
    } catch (err) {
      extraction = JSON.stringify({ model: env.AI_MODEL, source: 'email-text', error: String(err) });
      console.error('email text extraction failed', err);
    }
  }
  const notes = fields
    ? [fields.notes, ...emailNotes(e)].filter(Boolean).join('\n')
    : 'Az e-mailben nem volt PDF melléklet, és a szövegéből sem sikerült adatot kinyerni. Nézze meg az eredeti e-mailt, és töltse ki a mezőket vagy csatolja a PDF-et.';
  return insertBill(env.DB, { source: 'email', fields, pdfKey: null, rawEmailKey, emailFrom: e.from, emailSubject: e.subject, extraction, notes });
}

function isPdfAttachment(a: { mimeType: string; filename: string | null }): boolean {
  return a.mimeType.toLowerCase() === 'application/pdf' || !!a.filename?.toLowerCase().endsWith('.pdf');
}

const GMAIL_FORWARDING_SENDER = 'forwarding-noreply@google.com';

export async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const raw = await new Response(message.raw).arrayBuffer();
  const parsed = await PostalMime.parse(raw);
  const headerFrom = parsed.from && 'address' in parsed.from ? parsed.from.address : undefined;

  const gmailConfirm = [message.from, headerFrom].some((a) => a?.toLowerCase() === GMAIL_FORWARDING_SENDER);
  if (!gmailConfirm && !senderAllowed(env.ALLOWED_SENDERS, [message.from, headerFrom])) {
    console.warn('rejected email from', message.from, headerFrom);
    message.setReject('Sender not allowed');
    return;
  }

  const rawEmailKey = `raw/${crypto.randomUUID()}.eml`;
  await env.FILES.put(rawEmailKey, raw, { httpMetadata: { contentType: 'message/rfc822' } });

  const emailFrom = headerFrom ?? message.from;
  const emailSubject = parsed.subject?.slice(0, 300) ?? null;
  const pdfs = parsed.attachments.filter(isPdfAttachment);

  if (gmailConfirm) {
    // Gmail's "verify forwarding address" mail: surface the code and link in the review queue.
    const text = parsed.text ?? '';
    const code = /(?:code|kód)\D{0,20}(\d{6,12})/i.exec(text)?.[1] ?? /#(\d{6,12})/.exec(emailSubject ?? '')?.[1];
    const link = /https:\/\/mail[\w.-]*\.google\.com\/\S+/.exec(text)?.[0];
    await insertBill(env.DB, {
      source: 'email',
      fields: null,
      pdfKey: null,
      rawEmailKey,
      emailFrom,
      emailSubject,
      extraction: null,
      notes: ['Gmail továbbítási megerősítés (nem számla — elutasítható).', code && `Megerősítő kód: ${code}`, link && `Link: ${link}`]
        .filter(Boolean)
        .join('\n'),
    });
    return;
  }

  if (pdfs.length === 0) {
    await ingestEmailText(env, { from: emailFrom, subject: emailSubject, text: emailBodyText(parsed) }, rawEmailKey);
    return;
  }

  for (const [i, att] of pdfs.entries()) {
    const content = att.content;
    const bytes =
      typeof content === 'string'
        ? (new TextEncoder().encode(content).buffer as ArrayBuffer)
        : content instanceof ArrayBuffer
          ? content
          : (new Uint8Array(content).buffer as ArrayBuffer);
    await ingestPdf(env, {
      bytes,
      filename: att.filename ?? `bill-${i + 1}.pdf`,
      source: 'email',
      rawEmailKey,
      emailFrom,
      emailSubject,
    });
  }
}
