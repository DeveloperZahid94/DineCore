import { Pipe, PipeTransform } from '@angular/core';
import { formatMoney } from '@dinecore/domain';

/** {{ minorUnits | money: 'PKR' : 'en-PK' }} */
@Pipe({ name: 'money' })
export class MoneyPipe implements PipeTransform {
  transform(
    minor: number | null | undefined,
    currency: string,
    locale = 'en',
  ): string {
    return minor == null ? '' : formatMoney(minor, currency, locale);
  }
}
