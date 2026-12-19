export interface PrintOptions {
  /** Document title (the default file name for "Save as PDF"). Set as text, never parsed as HTML. */
  title: string;
  /** Plain print styles for the copy. */
  css: string;
  /** Print the element itself (true), or only what is inside it (false, the default). */
  withElement?: boolean;
}

/**
 * Prints one element alone, through a hidden frame, so the app around it never reaches paper.
 *
 * Nothing is interpolated into markup: the frame gets a fixed shell, the title is set through
 * `document.title` and the styles through `textContent`, and the body is a copy of DOM that
 * Angular has already rendered (so names, notes and numbers in it are escaped text).
 */
export function printElement(el: HTMLElement, { title, css, withElement = false }: PrintOptions): void {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  document.body.appendChild(frame);
  const doc = frame.contentDocument;
  const win = frame.contentWindow;
  if (!doc || !win) {
    frame.remove();
    window.print();
    return;
  }
  doc.open();
  doc.write('<!doctype html><html><head><meta charset="utf-8"><title></title></head><body></body></html>');
  doc.close();
  doc.title = title;
  const style = doc.createElement('style');
  style.textContent = css;
  doc.head.appendChild(style);
  doc.body.innerHTML = withElement ? el.outerHTML : el.innerHTML;
  // Angular's view attributes mean nothing on paper.
  doc.body.querySelectorAll('*').forEach((n) => [...n.attributes].forEach((a) => a.name.startsWith('_ng') && n.removeAttribute(a.name)));
  const done = () => setTimeout(() => frame.remove(), 500);
  win.addEventListener('afterprint', done, { once: true });
  // A moment for the copy to lay out before the print dialog snapshots it.
  setTimeout(() => {
    win.focus();
    win.print();
    setTimeout(done, 60_000);
  }, 50);
}
