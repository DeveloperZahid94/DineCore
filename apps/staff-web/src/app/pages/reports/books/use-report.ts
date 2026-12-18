import { HttpClient } from '@angular/common/http';
import { Pipe, type PipeTransform, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { API_URL, errorMessage } from '@dinecore/web-core';
import { TenantInfoService } from '../../dashboard/shared/tenant-info.service';
import { ReportFilters } from './report-filters';
import { amount } from './report-util';

type Extra = Record<string, string | number | null | undefined>;

/**
 * Loads one report from /api/v1/reports/{path} for the chosen period and branch, again whenever
 * they (or `extra`) change. A slow answer to an older question never overwrites a newer one.
 * Call from a field initializer (needs the injection context).
 */
export function useReport<T>(path: string | (() => string), extra: () => Extra = () => ({})) {
  const http = inject(HttpClient);
  const api = inject(API_URL);
  const f = inject(ReportFilters);
  const data = signal<T | null>(null);
  const loading = signal(false);
  const error = signal('');
  let seq = 0;

  const fetch = (more: Extra = {}) =>
    firstValueFrom(http.get<T>(`${api}/api/v1/reports/${typeof path === 'string' ? path : path()}`, { params: f.params({ ...extra(), ...more }) }));

  const load = async () => {
    if (!f.valid()) {
      error.set('Choose a start date on or before the end date.');
      return;
    }
    const mine = ++seq;
    loading.set(true);
    error.set('');
    try {
      const r = await fetch();
      if (mine === seq) data.set(r);
    } catch (err) {
      if (mine === seq) error.set(errorMessage(err));
    } finally {
      if (mine === seq) loading.set(false);
    }
  };

  effect(() => {
    f.query();
    extra();
    untracked(() => void load());
  });

  return { data, loading, error, load, fetch };
}

/** 2,300.00 in the restaurant's number format. */
@Pipe({ name: 'amt' })
export class AmountPipe implements PipeTransform {
  private readonly tenant = inject(TenantInfoService);
  transform(value: string | number | null | undefined): string {
    return value === null || value === undefined ? '—' : amount(value, this.tenant.locale());
  }
}

/** 8,299 (counts, in the restaurant's number format). */
@Pipe({ name: 'cnt' })
export class CountPipe implements PipeTransform {
  private readonly tenant = inject(TenantInfoService);
  transform(value: number | null | undefined): string {
    return value === null || value === undefined ? '—' : new Intl.NumberFormat(this.tenant.locale()).format(value);
  }
}
