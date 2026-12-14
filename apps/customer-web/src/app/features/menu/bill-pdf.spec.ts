import { billFileName, canvasToPdf, type PrintableBill } from './bill-pdf';

const bytes = (b: Blob) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(b);
  });

describe('bill PDF', () => {
  it('wraps the receipt image in a valid one-page PDF', async () => {
    // A tiny fake canvas: the PDF writer only needs the size and the JPEG bytes.
    const fake = { width: 1440, height: 2000, toDataURL: () => 'data:image/jpeg;base64,' + btoa('\xff\xd8\xff\xe0JPEGDATA\xff\xd9') } as unknown as HTMLCanvasElement;
    const pdf = canvasToPdf(fake);
    expect(pdf.type).toBe('application/pdf');
    const text = new TextDecoder('latin1').decode(await bytes(pdf));
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain('/Type /Page ');
    expect(text).toContain('/Filter /DCTDecode');
    expect(text).toContain('/MediaBox [0 0 420 583]');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    // xref points at real objects
    const startxref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe('xref');
    const firstObj = Number(/xref\n0 6\n0000000000 65535 f \n(\d{10})/.exec(text)?.[1]);
    expect(text.slice(firstObj, firstObj + 7)).toBe('1 0 obj');
  });

  it('names the file after the restaurant and bill', () => {
    expect(billFileName({ restaurant: 'Lahori Dhaba & Grill', billNumber: 'B2026-00001' } as PrintableBill)).toBe('Lahori-Dhaba-Grill-B2026-00001.pdf');
  });
});
