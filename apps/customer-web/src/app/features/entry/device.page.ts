import { ChangeDetectionStrategy, Component, ElementRef, HostListener, inject, OnInit, signal, viewChild } from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { Router, RouterLink } from '@angular/router';
import { AuroraComponent, IconComponent } from '@dinecore/ui';

/**
 * Demo inside a phone frame, so the guest experience can be shown from a laptop or a big screen.
 * On a phone-sized screen there is nothing to frame: it opens the demo full screen instead.
 */
@Component({
  selector: 'dc-device-page',
  imports: [RouterLink, AuroraComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <main class="stage" id="main">
      <dc-aurora class="bg" [intensity]="0.7" />
      <section class="intro">
        <span class="eyebrow">Guest experience · live demo</span>
        <h1>This is what your guests see</h1>
        <p>Tap around inside the phone: browse the menu, add dishes, place an order and track it — exactly as a guest would after scanning the table QR code.</p>
        <ul class="steps">
          <li><dc-icon name="qr" [size]="18" /> Guest scans the QR on the table</li>
          <li><dc-icon name="orders" [size]="18" /> Orders from the menu, no app to install</li>
          <li><dc-icon name="bell" [size]="18" /> Tracks the food, calls the waiter, asks for the bill</li>
        </ul>
        <div class="actions">
          <button type="button" class="btn" (click)="restart()"><dc-icon name="refresh" [size]="18" /> Restart demo</button>
          <a class="btn ghost" routerLink="/demo"><dc-icon name="expand" [size]="18" /> Open full screen</a>
        </div>
        <a class="back" routerLink="/">← Back</a>
      </section>

      <div class="device" [style.width.px]="W * scale()" [style.height.px]="H * scale()">
        <div class="phone" role="group" aria-label="Phone preview of the guest app" [style.transform]="'scale(' + scale() + ')'">
          <span class="btn-side power" aria-hidden="true"></span>
          <span class="btn-side vol" aria-hidden="true"></span>
          <div class="screen">
            <span class="island" aria-hidden="true"></span>
            <iframe #frame [src]="src()" title="DineCore guest app demo" (load)="onLoad()"></iframe>
            @if (!loaded()) { <div class="loading" aria-hidden="true"><span class="ring"></span></div> }
          </div>
        </div>
      </div>
    </main>
  `,
  styleUrl: './device.page.scss',
})
export class DevicePage implements OnInit {
  private readonly router = inject(Router);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly frame = viewChild<ElementRef<HTMLIFrameElement>>('frame');

  /** Outer size of the device: a 390 × 844 screen plus a 12 px bezel. The screen keeps real phone pixels; the device is scaled to fit. */
  protected readonly W = 414;
  protected readonly H = 868;
  protected readonly scale = signal(1);
  protected readonly loaded = signal(false);
  protected readonly src = signal(this.sanitizer.bypassSecurityTrustResourceUrl('/demo'));

  @HostListener('window:resize')
  protected fit() {
    if (typeof window === 'undefined') return;
    const stacked = window.innerWidth <= 960;
    const byHeight = (window.innerHeight - (stacked ? 32 : 48)) / this.H;
    const byWidth = (window.innerWidth - 32) / this.W;
    this.scale.set(Math.max(0.5, Math.min(1, byHeight, byWidth)));
  }

  ngOnInit() {
    this.fit();
    // Already on a phone: show the demo itself, not a phone inside a phone.
    if (typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches) {
      void this.router.navigateByUrl('/demo', { replaceUrl: true });
    }
  }

  /** Phones use overlay scrollbars; a desktop scrollbar would eat ~15 px of the 390 px screen and push sheets off the edge. */
  protected onLoad() {
    const doc = this.frame()?.nativeElement.contentDocument;
    if (doc && !doc.getElementById('dc-device-frame')) {
      const style = doc.createElement('style');
      style.id = 'dc-device-frame';
      style.textContent = '*{scrollbar-width:none}*::-webkit-scrollbar{display:none}';
      doc.head.appendChild(style);
    }
    this.loaded.set(true);
  }

  protected restart() {
    this.loaded.set(false);
    // Same-origin frame: reload it in place so the demo starts from the top.
    const win = this.frame()?.nativeElement.contentWindow;
    if (win) win.location.replace('/demo');
  }
}
