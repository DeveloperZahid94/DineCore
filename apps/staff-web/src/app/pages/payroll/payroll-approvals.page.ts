import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { AuthStore, API_URL } from '@dinecore/web-core';
import { StaffLeaveComponent } from './payroll-leave.component';
import { PayrollContext } from './payroll-context';

interface Person { id: string; fullName: string; status: string; isSelf: boolean }

/** Leave requests waiting for a decision (approved leave flows into the pay run). */
@Component({
  selector: 'dc-payroll-approvals',
  imports: [StaffLeaveComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="dc-page">
      <header class="p-head"><h1>Leave approvals</h1>
        <p class="dc-muted">Approved paid leave is paid to daily and hourly staff; unpaid leave comes off a monthly salary. Approved months lock their leave.</p></header>
      @if (auth.can('staff.manage')) {
        <dc-staff-leave [staff]="staff()" (pendingCount)="changed($event)" />
      } @else {
        <p class="dc-alert dc-alert--info">Leave is decided by people who manage staff. Ask the owner to give you that permission.</p>
      }
    </section>
  `,
  styles: `.p-head { margin-bottom: var(--dc-space-4); h1 { font-size: var(--dc-text-xl); } p { margin: 2px 0 0; max-width: 70ch; } }`,
})
export class PayrollApprovalsPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  private readonly ctx = inject(PayrollContext);
  protected readonly auth = inject(AuthStore);
  protected readonly staff = signal<Person[]>([]);
  private last: number | null = null;

  constructor() {
    if (this.auth.can('staff.read')) {
      void firstValueFrom(this.http.get<{ items: Person[] }>(`${this.api}/api/v1/staff`))
        .then((r) => this.staff.set(r.items))
        .catch(() => undefined);
    }
  }

  /** A decision changes the to-do list and maybe a draft pay run: refresh the overview. */
  protected changed(n: number) {
    if (this.last !== null && this.last !== n) void this.ctx.reload();
    this.last = n;
  }
}
