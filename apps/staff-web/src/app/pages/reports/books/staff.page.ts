import { ChangeDetectionStrategy, Component } from '@angular/core';
import type { ReportHead } from '@dinecore/contracts';
import { ReportFrameComponent } from './report-frame.component';
import { AmountPipe, CountPipe, useReport } from './use-report';
import { downloadReportCsv } from './report-util';

interface StaffRow {
  userId: string; name: string; roleName: string; hours: number; tables: number; guests: number; orders: number; sales: string;
  salesPerHour: string | null; calls: number; answered: number; avgResponse: number | null; onTime: number; missed: number;
  rating: number | null; reviews: number;
}
interface StaffReport {
  head: ReportHead;
  totals: { calls: number; answered: number; avgResponse: number | null; onTime: number; unassignedTables: number; hours: number };
  people: StaffRow[];
}

@Component({
  selector: 'dc-report-staff',
  imports: [ReportFrameComponent, AmountPipe, CountPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dc-report-frame title="Staff performance" description="Per person: hours on shift, tables and guests served, sales from their tables, guest calls and ratings."
                     [head]="r.data()?.head ?? null" [loading]="r.loading()" [error]="r.error()" (csv)="csv()">
      @if (r.data(); as d) {
        <div class="rpt-summary">
          <div><span>Hours on shift</span><strong>{{ d.totals.hours }}</strong></div>
          <div><span>Guest calls</span><strong>{{ d.totals.calls | cnt }}</strong></div>
          <div><span>Answered in time</span><strong>{{ pct(d.totals.onTime, d.totals.calls) }}</strong></div>
          <div><span>Average answer</span><strong>{{ secs(d.totals.avgResponse) }}</strong></div>
        </div>
        <div class="rpt-table-wrap">
          <table>
            <thead><tr><th scope="col">Person</th><th scope="col" class="num">Hours</th><th scope="col" class="num">Tables</th><th scope="col" class="num">Guests</th>
              <th scope="col" class="num">Orders</th><th scope="col" class="num">Sales</th><th scope="col" class="num">Sales / hour</th>
              <th scope="col" class="num">Calls</th><th scope="col" class="num">Answered</th><th scope="col" class="num">In time</th>
              <th scope="col" class="num">Missed</th><th scope="col" class="num">Avg. answer</th><th scope="col" class="num">Rating</th><th scope="col" class="num">Reviews</th></tr></thead>
            <tbody>
              @for (p of d.people; track p.userId) {
                <tr><td><strong>{{ p.name }}</strong><div class="dc-faint">{{ p.roleName }}</div></td>
                  <td class="num">{{ p.hours }}</td><td class="num">{{ p.tables | cnt }}</td><td class="num">{{ p.guests | cnt }}</td><td class="num">{{ p.orders | cnt }}</td>
                  <td class="num">{{ p.sales | amt }}</td><td class="num">{{ p.salesPerHour | amt }}</td>
                  <td class="num">{{ p.calls | cnt }}</td><td class="num">{{ p.answered | cnt }}</td><td class="num">{{ pct(p.onTime, p.answered) }}</td>
                  <td class="num" [class.neg]="p.missed > 0">{{ p.missed }}</td><td class="num">{{ secs(p.avgResponse) }}</td>
                  <td class="num">{{ p.rating ?? '—' }}</td><td class="num">{{ p.reviews | cnt }}</td></tr>
              } @empty { <tr><td colspan="14" class="rpt-empty">No shifts, tables or calls in this period.</td></tr> }
            </tbody>
          </table>
        </div>
        <p class="rpt-note">Sales are paid bills of the tables someone served. “In time” means answered within the branch's call time.
          @if (d.totals.unassignedTables) { {{ d.totals.unassignedTables }} tables had no waiter assigned. }</p>
      }
    </dc-report-frame>
  `,
})
export class StaffReportPage {
  protected readonly r = useReport<StaffReport>('staff');

  protected pct(n: number, of: number) {
    return of ? `${Math.round((n / of) * 100)}%` : '—';
  }

  protected secs(s: number | null) {
    if (s === null || s === undefined) return '—';
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }

  protected csv() {
    const d = this.r.data();
    if (!d) return;
    downloadReportCsv('staff-performance', 'Staff performance', d.head, [{
      headers: ['Person', 'Role', 'Hours', 'Tables', 'Guests', 'Orders', 'Sales', 'Sales per hour', 'Calls', 'Answered', 'Answered in time',
                'Missed', 'Average answer (seconds)', 'Rating', 'Reviews'],
      rows: d.people.map((p) => [p.name, p.roleName, p.hours, p.tables, p.guests, p.orders, p.sales, p.salesPerHour ?? '', p.calls, p.answered,
                                  p.onTime, p.missed, p.avgResponse ?? '', p.rating ?? '', p.reviews]),
    }]);
  }
}
