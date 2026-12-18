import { ChangeDetectionStrategy, Component, computed, effect, inject, input, model, untracked } from '@angular/core';
import { MONEY_ACCOUNT_KIND_LABEL, type MoneyAccount } from '@dinecore/contracts';
import { BranchStore } from '@dinecore/web-core';
import { MoneyAccountsStore, type AccountPurpose } from './money-accounts.store';

/**
 * "Received into" / "Paid from": one of the branch's money accounts. Starts on the account
 * last used for this purpose on this device. With `advance`, also offers paying from the
 * supplier's advance (value 'advance').
 */
@Component({
  selector: 'dc-account-select',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <label class="dc-field"><span>{{ label() }}</span>
      <select class="dc-select" [name]="name()" [disabled]="disabled()" (change)="choose($any($event.target).value)">
        @if (advance()) { <option value="advance" [selected]="value() === 'advance'">Supplier's advance (no money moves)</option> }
        @for (a of accounts(); track a.id) {
          <option [value]="a.id" [selected]="a.id === value()">{{ a.name }} · {{ kind[a.kind] }}</option>
        }
      </select>
      @if (loaded() && !accounts().length) { <small>No accounts yet. The branch's cash drawer is used; set up accounts in Settings → Accounts.</small> }
    </label>
  `,
})
export class AccountSelectComponent {
  private readonly store = inject(MoneyAccountsStore);
  private readonly branches = inject(BranchStore);

  readonly label = input('Account');
  readonly name = input('accountId');
  readonly purpose = input<AccountPurpose>('pay');
  readonly advance = input(false);
  readonly disabled = input(false);
  /** Which branch's accounts (defaults to the branch being worked in). */
  readonly branchId = input<string | null>(null);
  readonly value = model('');

  protected readonly kind = MONEY_ACCOUNT_KIND_LABEL;
  private readonly branch = computed(() => this.branchId() ?? this.branches.currentId());
  protected readonly accounts = computed<MoneyAccount[]>(() => this.store.listFor(this.branch()) ?? []);
  protected readonly loaded = computed(() => this.store.listFor(this.branch()) !== null);

  constructor() {
    effect(() => {
      const b = this.branch();
      if (!b) return;
      untracked(() => void this.store.load(b).then((list) => {
        const v = this.value();
        if (v === 'advance' || list.some((a) => a.id === v)) return;
        this.value.set(this.store.defaultFor(list, this.purpose(), b));
      }).catch(() => undefined));
    });
  }

  protected choose(id: string) {
    this.value.set(id);
    this.store.remember(this.purpose(), id, this.branch());
  }
}
