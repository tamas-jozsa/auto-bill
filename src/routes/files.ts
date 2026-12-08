import { Hono } from 'hono';
import PostalMime from 'postal-mime';
import { getBill } from '../db';
import type { AppEnv } from '../types';
import { canSeeBill, intParam, notFound } from './common';

export const files = new Hono<AppEnv>();

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/**
 * The original e-mail rendered for reading (admins only). The e-mail HTML is untrusted, so the
 * page is sandboxed: no scripts, no remote resources (blocks tracking pixels), links open in a new tab.
 */
files.get('/bills/:id/email', async (c) => {
  const id = intParam(c, 'id');
  if (!id || c.get('user').role !== 'admin') return notFound(c);
  const bill = await getBill(c.env.DB, id);
  const obj = bill?.raw_email_key ? await c.env.FILES.get(bill.raw_email_key) : null;
  if (!obj) return notFound(c);
  const mail = await PostalMime.parse(await obj.arrayBuffer());
  const addr = (a: { name?: string; address?: string } | undefined) => (a ? [a.name, a.address && `<${a.address}>`].filter(Boolean).join(' ') : '');
  const rows: [string, string][] = [
    ['Feladó', addr(mail.from as { name?: string; address?: string } | undefined)],
    ['Címzett', (mail.to ?? []).map((a) => addr(a as { name?: string; address?: string })).join(', ')],
    ['Tárgy', mail.subject ?? ''],
    ['Dátum', mail.date && !Number.isNaN(Date.parse(mail.date)) ? `${new Date(mail.date).toISOString().slice(0, 16).replace('T', ' ')} UTC` : (mail.date ?? '')],
    ['Mellékletek', mail.attachments.map((a) => a.filename ?? a.mimeType).join(', ')],
  ];
  const header = `<div style="font:14px/1.5 system-ui,sans-serif;background:#f6f7fb;border-bottom:1px solid #dde1ea;padding:12px 16px;margin:-8px -8px 16px;color:#1b1f2a">
<table style="border-collapse:collapse">${rows
    .filter(([, v]) => v)
    .map(([k, v]) => `<tr><td style="color:#6b7280;padding:2px 14px 2px 0;vertical-align:top">${k}</td><td>${esc(v)}</td></tr>`)
    .join('')}</table></div>`;
  const body = mail.html?.trim()
    ? mail.html
    : `<pre style="white-space:pre-wrap;font:14px/1.5 system-ui,sans-serif">${esc(mail.text ?? '')}</pre>`;
  const html = `<!doctype html><meta charset="utf-8"><base target="_blank"><title>${esc(mail.subject ?? `Számla #${id}`)}</title>${header}${body}`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy':
        "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'private, max-age=300',
    },
  });
});

files.get('/bills/:id/:kind{pdf|proof|raw}', async (c) => {
  const id = intParam(c, 'id');
  if (!id) return notFound(c);
  const kind = c.req.param('kind');
  const user = c.get('user');
  if (kind === 'raw' && user.role !== 'admin') return notFound(c);
  if (!(await canSeeBill(c.env.DB, user, id))) return notFound(c);

  const bill = await getBill(c.env.DB, id);
  const key = kind === 'pdf' ? bill?.pdf_key : kind === 'proof' ? bill?.proof_key : bill?.raw_email_key;
  if (!key) return notFound(c);
  const obj = await c.env.FILES.get(key);
  if (!obj) return notFound(c);

  const ext = kind === 'raw' ? 'eml' : (key.split('.').pop() ?? 'bin');
  const headers = new Headers({
    'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
    'content-disposition': `${kind === 'raw' ? 'attachment' : 'inline'}; filename="bill-${id}-${kind}.${ext}"`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=300',
  });
  // Uploaded files are untrusted: never let them run script in our origin. PDFs still render in the viewer.
  if (kind !== 'pdf' || !headers.get('content-type')?.includes('pdf')) headers.set('content-security-policy', 'sandbox');
  return new Response(obj.body, { headers });
});
