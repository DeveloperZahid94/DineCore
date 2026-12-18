import { HttpClient } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { SHIFTS, shiftLabel, staffInviteSchema, type ShiftCode, type StaffPage as PageCode, type StaffShift, type TemporaryCredentials } from '@dinecore/contracts';
import { IconComponent, PagerComponent, RevealDirective, SheetComponent, PAGE_SIZE } from '@dinecore/ui';
import { API_URL, AuthStore, BranchStore, ToastService, errorCode, errorMessage, fieldErrors } from '@dinecore/web-core';
import { ConfirmComponent } from '../dashboard/shared/confirm.component';
import { relativeTime } from '../dashboard/shared/format';
import { StaffShiftsComponent } from './staff-shifts.component';
import { StaffPerformanceComponent } from './staff-performance.component';
import { StaffMessagesComponent } from './staff-messages.component';
import { StaffCredentialsComponent } from './staff-credentials.component';
import { NAV } from '../../core/nav';
import { ModulesStore } from '../../core/modules.store';

interface StaffMember {
  id: string; email: string; fullName: string; phone: string | null; role: string; roleName: string; rank: number;
  status: 'invited' | 'active' | 'disabled'; branchIds: string[]; lastLoginAt: string | null; createdAt: string; version: number; isSelf: boolean;
  /** Tables at once: null = role default; capacity = what applies. */
  maxTables: number | null; capacity: number; onShift: boolean;
  /** Signs in with a temporary password and must choose their own. */
  temporaryPassword?: boolean;
  /** Pages they can open (null = all their role allows) and their planned shift. */
  pages: PageCode[] | null;
  shift: StaffShift | null;
}
interface Issued { name: string; credentials: TemporaryCredentials; emailed: boolean }
interface IssuedResponse { id: string; credentials: TemporaryCredentials; emailed: boolean }
interface Role { code: string; name: string; description: string; rank: number; assignable: boolean; permissions: string[] }

interface Draft {
  email: string; fullName: string; phone: string; role: string; branchIds: string[]; status: 'active' | 'disabled'; maxTables: string;
  access: 'invite' | 'password'; sendEmail: boolean;
  pages: PageCode[]; shiftCode: ShiftCode | ''; shiftStarts: string; shiftEnds: string;
}

@Component({
  selector: 'dc-staff-page',
  imports: [FormsModule, SheetComponent, ConfirmComponent, IconComponent, RevealDirective, PagerComponent, StaffShiftsComponent, StaffPerformanceComponent, StaffMessagesComponent, StaffCredentialsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './staff.page.html',
  styleUrl: './staff.page.scss',
})
export class StaffPage {
  private readonly http = inject(HttpClient);
  private readonly api = inject(API_URL);
  protected readonly auth = inject(AuthStore);
  protected readonly branches = inject(BranchStore);
  private readonly toast = inject(ToastService);
  private readonly modules = inject(ModulesStore);
  protected readonly relativeTime = relativeTime;
  protected readonly shifts = SHIFTS;
  protected readonly shiftLabel = shiftLabel;
  /** Pages a manager can give, in menu order (those the restaurant's plan includes). */
  protected readonly pageChoices = computed(() => NAV.filter((n) => n.page && this.modules.has(n.module)));
  protected readonly formTab = signal<'details' | 'pages' | 'shift'>('details');

  protected readonly staff = signal<StaffMember[] | null>(null);
  protected readonly roles = signal<Role[]>([]);
  protected readonly error = signal('');
  protected readonly filter = signal('');
  protected readonly saving = signal(false);
  protected readonly editing = signal<StaffMember | 'new' | null>(null);
  protected readonly errors = signal<Record<string, string>>({});
  protected readonly inviteLink = signal<string | null>(null);
  protected readonly removing = signal<StaffMember | null>(null);
  /** A temporary password just issued: shown once. */
  protected readonly issued = signal<Issued | null>(null);
  protected readonly resetting = signal<StaffMember | null>(null);
  protected readonly resetEmail = signal(false);
  protected readonly resetDone = signal<Issued | null>(null);
  protected readonly restaurantName = computed(() => this.auth.user()?.tenantName ?? '');
  protected draft: Draft = this.blank();

  protected readonly canManage = computed(() => this.auth.can('staff.manage'));
  protected readonly tab = signal<'team' | 'shifts' | 'messages' | 'performance'>('team');
  protected readonly canReport = computed(() => this.auth.can('report.read'));
  protected readonly assignable = computed(() => this.roles().filter((r) => r.assignable));
  protected readonly branchName = computed(() => new Map(this.branches.branches().map((b) => [b.id, b.name])));
  protected readonly visible = computed(() => {
    const q = this.filter().trim().toLowerCase();
    return (this.staff() ?? []).filter((s) => !q || s.fullName.toLowerCase().includes(q) || s.email.includes(q) || s.roleName.toLowerCase().includes(q));
  });
  /** Paged on screen (staff lists are small, so they load at once and search is instant). */
  protected readonly page = signal(1);
  protected readonly pageSize = signal(PAGE_SIZE);
  protected readonly paged = computed(() => {
    const start = (this.page() - 1) * this.pageSize();
    return this.visible().slice(start, start + this.pageSize());
  });
  protected readonly counts = computed(() => {
    const list = this.staff() ?? [];
    return { active: list.filter((s) => s.status === 'active').length, invited: list.filter((s) => s.status === 'invited').length };
  });

  constructor() {
    void this.load();
    // A new search starts again at page 1.
    effect(() => {
      this.filter();
      untracked(() => this.page.set(1));
    });
    // Removing people can leave the current page empty: step back.
    effect(() => {
      const pages = Math.max(1, Math.ceil(this.visible().length / this.pageSize()));
      if (this.page() > pages) untracked(() => this.page.set(pages));
    });
  }

  protected setPageSize(n: number) {
    this.pageSize.set(n);
    this.page.set(1);
  }

  private blank(): Draft {
    const current = this.branches.currentId();
    return { email: '', fullName: '', phone: '', role: 'waiter', branchIds: current ? [current] : [], status: 'active', maxTables: '', access: 'invite', sendEmail: false,
             // New people start with "My dashboard" only; the manager gives the rest.
             pages: [], shiftCode: '', shiftStarts: '', shiftEnds: '' };
  }

  async load() {
    try {
      const [s, r] = await Promise.all([
        firstValueFrom(this.http.get<{ items: StaffMember[] }>(`${this.api}/api/v1/staff`)),
        firstValueFrom(this.http.get<{ items: Role[] }>(`${this.api}/api/v1/roles`)),
      ]);
      this.staff.set(s.items);
      this.roles.set(r.items);
      this.error.set('');
    } catch (err) {
      this.error.set(errorMessage(err));
    }
  }

  protected canEdit(s: StaffMember) {
    if (!this.canManage()) return false;
    if (s.isSelf) return true;
    const mine = this.roles().find((r) => r.code === this.auth.user()?.role)?.rank ?? 0;
    return s.rank > mine;
  }

  protected roleDescription(code: string) {
    return this.roles().find((r) => r.code === code)?.description ?? '';
  }

  protected open(s: StaffMember | 'new') {
    this.errors.set({});
    this.inviteLink.set(null);
    this.issued.set(null);
    this.draft = s === 'new'
      ? this.blank()
      : { email: s.email, fullName: s.fullName, phone: s.phone ?? '', role: s.role, branchIds: [...s.branchIds], status: s.status === 'disabled' ? 'disabled' : 'active',
          maxTables: s.maxTables == null ? '' : String(s.maxTables), access: 'invite', sendEmail: false,
          // Chosen before pages existed (null): show everything the role allows, ticked.
          pages: s.pages ? [...s.pages] : this.rolePages(s.role),
          shiftCode: s.shift?.code ?? '', shiftStarts: s.shift?.starts ?? '', shiftEnds: s.shift?.ends ?? '' };
    if (s === 'new' && !this.assignable().some((r) => r.code === this.draft.role)) this.draft.role = this.assignable().at(-1)?.code ?? '';
    this.formTab.set('details');
    this.editing.set(s);
  }

  /** Can this role use the page at all? (Pages only narrow the role.) */
  protected roleAllows(role: string, page: PageCode | undefined): boolean {
    const n = NAV.find((x) => x.page === page);
    const perms = this.roles().find((r) => r.code === role)?.permissions ?? [];
    return !!n && (!n.perms.length || n.perms.some((p) => perms.includes(p)));
  }

  private rolePages(role: string): PageCode[] {
    return this.pageChoices().filter((n) => this.roleAllows(role, n.page)).map((n) => n.page as PageCode);
  }

  protected hasPage(page: PageCode | undefined) {
    return !!page && this.draft.pages.includes(page);
  }

  protected togglePage(page: PageCode | undefined) {
    if (!page) return;
    const i = this.draft.pages.indexOf(page);
    if (i >= 0) this.draft.pages.splice(i, 1);
    else this.draft.pages.push(page);
  }

  protected allPages(on: boolean) {
    this.draft.pages = on ? this.rolePages(this.draft.role) : [];
  }

  /** Picking a shift suggests its usual times; the manager can change them. */
  protected pickShift(code: ShiftCode | '') {
    this.draft.shiftCode = code;
    const preset = SHIFTS.find((x) => x.code === code);
    this.draft.shiftStarts = preset?.starts ?? '';
    this.draft.shiftEnds = preset?.ends ?? '';
  }

  /** What is saved: pages the role can use (others never count), and the shift or null. */
  private access(role: string): { pages: PageCode[]; shift: StaffShift | null } {
    const d = this.draft;
    return {
      pages: d.pages.filter((p) => this.roleAllows(role, p)),
      shift: d.shiftCode ? { code: d.shiftCode, starts: d.shiftStarts, ends: d.shiftEnds } : null,
    };
  }

  /** Open the tab that holds the first error, so it is not hidden behind another tab. */
  private showErrorTab() {
    const keys = Object.keys(this.errors());
    if (keys.some((k) => ['fullName', 'email', 'role', 'branchIds', 'phone'].includes(k))) this.formTab.set('details');
    else if (keys.some((k) => k.startsWith('pages'))) this.formTab.set('pages');
    else if (keys.some((k) => k.startsWith('shift') || k === 'maxTables')) this.formTab.set('shift');
  }

  protected pageSummary(s: StaffMember): string {
    if (!s.pages) return 'All pages for this role';
    const names = s.pages.map((p) => NAV.find((n) => n.page === p)?.label ?? p);
    return names.length ? names.join(', ') : 'My dashboard only';
  }

  protected toggleBranch(id: string) {
    const i = this.draft.branchIds.indexOf(id);
    if (i >= 0) this.draft.branchIds.splice(i, 1);
    else this.draft.branchIds.push(id);
  }

  /** '' = role default (null); otherwise a whole number. */
  private maxTables(): number | null {
    const v = String(this.draft.maxTables ?? '').trim();
    return v === '' ? null : Math.max(0, Math.min(50, Math.round(Number(v)) || 0));
  }

  /** What the role gives when the field is empty. */
  protected roleDefaultTables(role: string) {
    return role === 'waiter' ? 4 : 0;
  }

  protected async save() {
    const target = this.editing();
    if (!target) return;
    this.saving.set(true);
    this.errors.set({});
    try {
      if (target === 'new') {
        const parsed = staffInviteSchema.safeParse({ email: this.draft.email, fullName: this.draft.fullName, role: this.draft.role, branchIds: this.draft.branchIds,
          maxTables: this.maxTables(), access: this.draft.access, sendEmail: this.draft.access === 'password' && this.draft.sendEmail,
          ...this.access(this.draft.role) });
        if (!parsed.success) {
          this.errors.set(Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.'), i.message])));
          this.showErrorTab();
          return;
        }
        if (parsed.data.access === 'password') {
          const made = await firstValueFrom(this.http.post<IssuedResponse>(`${this.api}/api/v1/staff`, parsed.data));
          this.toast.success(`${parsed.data.fullName} can sign in now`);
          this.issued.set({ name: parsed.data.fullName, credentials: made.credentials, emailed: made.emailed });
          await this.load();
          return;
        }
        const res = await firstValueFrom(this.http.post<{ id: string; inviteUrl?: string }>(`${this.api}/api/v1/staff`, parsed.data));
        this.toast.success(`Invitation sent to ${parsed.data.email}`);
        await this.load();
        if (res.inviteUrl) this.inviteLink.set(res.inviteUrl);
        else this.editing.set(null);
      } else {
        await firstValueFrom(this.http.put(`${this.api}/api/v1/staff/${target.id}`, {
          version: target.version, fullName: this.draft.fullName, phone: this.draft.phone || null,
          role: target.isSelf ? target.role : this.draft.role,
          branchIds: target.isSelf ? target.branchIds : this.draft.branchIds,
          status: target.isSelf ? (target.status === 'disabled' ? 'disabled' : 'active') : this.draft.status,
          maxTables: this.maxTables(),
          // Your own pages are not yours to change (the database keeps them); your shift is.
          ...(target.isSelf ? { pages: target.pages, shift: this.access(target.role).shift } : this.access(this.draft.role)),
        }));
        this.toast.success('Saved');
        this.editing.set(null);
        await this.load();
      }
    } catch (err) {
      if (errorCode(err) === 'version_conflict') {
        this.toast.error('This person was changed by someone else — the list has been reloaded.');
        this.editing.set(null);
        await this.load();
      } else {
        this.errors.set(fieldErrors(err));
        this.showErrorTab();
        this.toast.error(errorMessage(err));
      }
    } finally {
      this.saving.set(false);
    }
  }

  protected async reinvite(s: StaffMember) {
    try {
      const res = await firstValueFrom(this.http.post<{ ok: boolean; inviteUrl?: string }>(`${this.api}/api/v1/staff/${s.id}/reinvite`, {}));
      this.toast.success(`New invitation sent to ${s.email}`);
      if (res.inviteUrl) {
        this.open(s);
        this.inviteLink.set(res.inviteUrl);
      }
    } catch (err) {
      this.toast.error(errorMessage(err));
    }
  }

  protected askReset(s: StaffMember) {
    this.resetEmail.set(false);
    this.resetting.set(s);
  }

  /** New temporary password (or activation of an unaccepted invitation), shown once. */
  protected async reset() {
    const s = this.resetting();
    if (!s) return;
    this.saving.set(true);
    try {
      const r = await firstValueFrom(this.http.post<IssuedResponse>(`${this.api}/api/v1/staff/${s.id}/reset-password`, { sendEmail: this.resetEmail() }));
      this.resetting.set(null);
      this.resetDone.set({ name: s.fullName, credentials: r.credentials, emailed: r.emailed });
      await this.load();
    } catch (err) {
      this.toast.error(errorMessage(err));
    } finally {
      this.saving.set(false);
    }
  }

  protected async copyLink() {
    const link = this.inviteLink();
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      this.toast.success('Invitation link copied');
    } catch {
      this.toast.error('Could not copy — select the link and copy it manually.');
    }
  }

  protected async remove() {
    const s = this.removing();
    if (!s) return;
    this.saving.set(true);
    try {
      await firstValueFrom(this.http.post(`${this.api}/api/v1/staff/${s.id}/archive`, { version: s.version }));
      this.toast.success(`${s.fullName} removed`);
      await this.load();
    } catch (err) {
      this.toast.error(errorMessage(err));
      await this.load();
    } finally {
      this.removing.set(null);
      this.saving.set(false);
    }
  }

  protected initials(name: string) {
    return name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  }
}
