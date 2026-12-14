import { formatMoney, toMinor } from '@dinecore/domain';

/** Everything printed on the guest's bill. */
export interface PrintableBill {
  restaurant: string;
  branch: string;
  table: string;
  billNumber: string;
  createdAt: string;
  status: string;
  currency: string;
  locale: string;
  items: { description: string; quantity: number; lineTotal: string }[];
  subtotal: string;
  charges: { name: string; rate: string; amount: string; included: boolean }[];
  total: string;
  paid: string;
  remaining: string;
  taxRegistration: string | null;
  parts?: { label: string; amount: string; status: string; mine: boolean }[];
  splitMode?: string | null;
}

const W = 720; // CSS px; drawn at 2x for a sharp PDF
const PAD = 48;
const FONT = '"Manrope Variable", system-ui, -apple-system, "Segoe UI", sans-serif';
const SERIF = '"Fraunces Variable", Georgia, serif';
const INK = '#1c1917';
const MUTED = '#6b645d';
const LINE = '#e7e2dc';
const ACCENT = '#c2410c';

type Row =
  | { kind: 'text'; text: string; font: string; color: string; h: number; align?: 'left' | 'center' }
  | { kind: 'pair'; left: string; right: string; font: string; color: string; h: number }
  | { kind: 'rule'; dashed: boolean; h: number }
  | { kind: 'gap'; h: number }
  | { kind: 'stamp'; text: string; color: string; h: number };

const rate = (r: string) => (r.includes('.') ? r.replace(/\.?0+$/, '') : r);

/** Wraps text to the given width. */
function wrap(ctx: CanvasRenderingContext2D, text: string, font: string, width: number): string[] {
  ctx.font = font;
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width > width && line) {
      out.push(line);
      line = word;
    } else line = next;
  }
  if (line) out.push(line);
  return out;
}

/** Lays the bill out as a receipt and draws it on a canvas (any script / symbol renders correctly). */
export function renderBill(b: PrintableBill): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');
  const money = (v: string) => formatMoney(toMinor(v), b.currency, b.locale);
  const when = new Intl.DateTimeFormat(b.locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(b.createdAt));
  const inner = W - PAD * 2;
  const rows: Row[] = [];

  for (const l of wrap(ctx, b.restaurant, `700 34px ${SERIF}`, inner)) rows.push({ kind: 'text', text: l, font: `700 34px ${SERIF}`, color: INK, h: 42, align: 'center' });
  rows.push({ kind: 'text', text: b.branch, font: `500 17px ${FONT}`, color: MUTED, h: 26, align: 'center' });
  rows.push({ kind: 'gap', h: 18 });
  rows.push({ kind: 'pair', left: `Bill ${b.billNumber}`, right: b.table, font: `700 17px ${FONT}`, color: INK, h: 26 });
  rows.push({ kind: 'pair', left: when, right: b.status === 'paid' ? 'Paid' : 'Final bill', font: `500 16px ${FONT}`, color: MUTED, h: 26 });
  rows.push({ kind: 'rule', dashed: true, h: 28 });

  for (const it of b.items) {
    const lines = wrap(ctx, `${it.quantity} × ${it.description}`, `500 18px ${FONT}`, inner - 140);
    lines.forEach((l, i) => rows.push(i === 0
      ? { kind: 'pair', left: l, right: money(it.lineTotal), font: `500 18px ${FONT}`, color: INK, h: 30 }
      : { kind: 'text', text: l, font: `500 18px ${FONT}`, color: INK, h: 26 }));
  }
  rows.push({ kind: 'rule', dashed: true, h: 28 });
  rows.push({ kind: 'pair', left: 'Subtotal', right: money(b.subtotal), font: `500 17px ${FONT}`, color: MUTED, h: 28 });
  for (const c of b.charges) {
    rows.push({ kind: 'pair', left: `${c.name} ${rate(c.rate)}%${c.included ? ' (incl.)' : ''}`, right: money(c.amount), font: `500 17px ${FONT}`, color: MUTED, h: 28 });
  }
  rows.push({ kind: 'rule', dashed: false, h: 24 });
  rows.push({ kind: 'pair', left: 'Total', right: money(b.total), font: `800 26px ${FONT}`, color: INK, h: 40 });
  if (toMinor(b.paid) > 0 && b.status !== 'paid') {
    rows.push({ kind: 'pair', left: 'Paid', right: money(b.paid), font: `500 17px ${FONT}`, color: MUTED, h: 28 });
    rows.push({ kind: 'pair', left: 'Left to pay', right: money(b.remaining), font: `700 18px ${FONT}`, color: ACCENT, h: 30 });
  }

  if (b.parts?.length) {
    rows.push({ kind: 'gap', h: 14 });
    rows.push({ kind: 'text', text: b.splitMode === 'equal' ? 'SPLIT EQUALLY' : b.splitMode === 'by_guest' ? 'EACH PAYS FOR THEIR OWN' : 'SPLIT', font: `800 14px ${FONT}`, color: MUTED, h: 24 });
    for (const p of b.parts) {
      rows.push({
        kind: 'pair', left: `${p.mine ? 'Your share' : p.label}${p.status === 'paid' ? ' · paid' : ''}`, right: money(p.amount),
        font: `${p.mine ? 800 : 500} 17px ${FONT}`, color: p.mine ? ACCENT : INK, h: 28,
      });
    }
  }

  rows.push({ kind: 'gap', h: 18 });
  if (b.status === 'paid') rows.push({ kind: 'stamp', text: 'PAID — THANK YOU', color: '#15803d', h: 64 });
  if (b.taxRegistration) rows.push({ kind: 'text', text: b.taxRegistration, font: `500 15px ${FONT}`, color: MUTED, h: 24, align: 'center' });
  rows.push({ kind: 'text', text: 'Thank you for dining with us!', font: `600 17px ${FONT}`, color: INK, h: 30, align: 'center' });
  rows.push({ kind: 'text', text: 'Powered by DineCore', font: `500 13px ${FONT}`, color: MUTED, h: 22, align: 'center' });

  const H = PAD * 2 + rows.reduce((s, r) => s + r.h, 0);
  const scale = 2;
  canvas.width = W * scale;
  canvas.height = H * scale;
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = ACCENT;
  ctx.fillRect(0, 0, W, 8);
  ctx.textBaseline = 'middle';

  let y = PAD;
  for (const r of rows) {
    const mid = y + r.h / 2;
    if (r.kind === 'text') {
      ctx.font = r.font;
      ctx.fillStyle = r.color;
      ctx.textAlign = r.align === 'left' ? 'left' : 'center';
      ctx.fillText(r.text, r.align === 'left' ? PAD : W / 2, mid);
    } else if (r.kind === 'pair') {
      ctx.font = r.font;
      ctx.fillStyle = r.color;
      ctx.textAlign = 'left';
      ctx.fillText(r.left, PAD, mid);
      ctx.textAlign = 'right';
      ctx.fillText(r.right, W - PAD, mid);
    } else if (r.kind === 'rule') {
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 2;
      ctx.setLineDash(r.dashed ? [8, 6] : []);
      ctx.beginPath();
      ctx.moveTo(PAD, mid);
      ctx.lineTo(W - PAD, mid);
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (r.kind === 'stamp') {
      ctx.font = `800 20px ${FONT}`;
      const w = ctx.measureText(r.text).width + 40;
      ctx.strokeStyle = r.color;
      ctx.lineWidth = 3;
      ctx.strokeRect(W / 2 - w / 2, y + 8, w, r.h - 20);
      ctx.fillStyle = r.color;
      ctx.textAlign = 'center';
      ctx.fillText(r.text, W / 2, mid - 2);
    }
    y += r.h;
  }
  return canvas;
}

/** A one-page PDF containing the receipt image (JPEG), sized to the receipt. */
export function canvasToPdf(canvas: HTMLCanvasElement): Blob {
  const jpeg = Uint8Array.from(atob(canvas.toDataURL('image/jpeg', 0.92).split(',')[1]), (c) => c.charCodeAt(0));
  const pw = 420; // points (~148 mm wide)
  const ph = Math.round((pw * canvas.height) / canvas.width);
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (chunk: string | Uint8Array) => {
    const bytes = typeof chunk === 'string' ? enc.encode(chunk) : chunk;
    parts.push(bytes);
    size += bytes.length;
  };
  const obj = (n: number, body: string) => {
    offsets[n] = size;
    push(`${n} 0 obj\n${body}\nendobj\n`);
  };
  const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;

  push('%PDF-1.4\n%âãÏÓ\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  offsets[4] = size;
  push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
  push(jpeg);
  push('\nendstream\nendobj\n');
  obj(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const xref = size;
  push(`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`);
  push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts as BlobPart[], { type: 'application/pdf' });
}

export function billFileName(b: PrintableBill) {
  return `${b.restaurant.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}-${b.billNumber}.pdf`;
}

/** Builds the PDF (after fonts are ready). */
export async function billPdf(b: PrintableBill): Promise<File> {
  await document.fonts?.ready;
  return new File([canvasToPdf(renderBill(b))], billFileName(b), { type: 'application/pdf' });
}

/** Saves the PDF to the device. */
export function saveFile(file: File) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
