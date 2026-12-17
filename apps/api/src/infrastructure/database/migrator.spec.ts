import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildPlan, planProblem, readMigrationFiles, type Ledger } from './migrator';

const dir = mkdtempSync(join(tmpdir(), 'dc-migrator-'));
const write = (path: string, sql: string) => writeFileSync(join(dir, path), sql);
beforeAll(() => {
  ['migrations', 'functions', 'seed'].forEach((d) => mkdirSync(join(dir, d)));
  write('migrations/V001__first.sql', '\\set ON_ERROR_STOP on\nCREATE TABLE a (id int);\n');
  write('migrations/V002__second.sql', '-- DROP TABLE is only a comment\nALTER TABLE a DROP COLUMN id;\n');
  write('functions/R__10_fn.sql', 'SELECT 1;\n');
});
afterAll(() => rmSync(dir, { recursive: true }));

const files = () => readMigrationFiles(dir);
const ledger = (change: Partial<Ledger> = {}): Ledger => {
  const [a, b, fn] = files();
  return {
    migrations: [a, b].map((f) => ({ version: f.version as string, name: f.name, checksum: f.checksum, appliedAt: '2026-01-01' })),
    scripts: [{ path: fn.path, checksum: fn.checksum, previous: [], appliedAt: '2026-01-01' }],
    ...change,
  };
};
const states = (l: Ledger) => buildPlan(files(), l).items.map((i) => i.state);

describe('migration plan', () => {
  it('lists everything as pending on an empty database, in order', () => {
    const plan = buildPlan(files(), { migrations: [], scripts: [] });
    expect(plan.pending.map((p) => p.path)).toEqual(['db/migrations/V001__first.sql', 'db/migrations/V002__second.sql', 'db/functions/R__10_fn.sql']);
    expect(plan.pending.map((p) => p.destructive)).toEqual([false, true, false]);
    expect(planProblem(plan, true)).toBeNull();
  });

  it('has nothing to do when all is applied, and ignores line endings', () => {
    const l = ledger();
    write('migrations/V001__first.sql', '\\set ON_ERROR_STOP on\r\nCREATE TABLE a (id int);\r\n');
    expect(states(l)).toEqual(['applied', 'applied', 'applied']);
  });

  it('accepts a migration applied by hand, which has no checksum', () => {
    const l = ledger();
    l.migrations[1].checksum = null;
    expect(states(l)).toEqual(['applied', 'applied', 'applied']);
  });

  it('refuses a migration edited after it was applied', () => {
    const l = ledger();
    l.migrations[0].checksum = 'other';
    const plan = buildPlan(files(), l);
    expect(planProblem(plan, false)?.code).toBe('edited');
  });

  it('never lets an older server undo newer work from the console', () => {
    const l = ledger();
    l.scripts[0] = { ...l.scripts[0], previous: [l.scripts[0].checksum], checksum: 'newer' };
    const older = buildPlan(files(), l);
    expect(older.items[2].state).toBe('older');
    expect(planProblem(older, true)?.code).toBe('database_newer');
    expect(planProblem(older, false)).toBeNull(); // the command line may go back on purpose

    const ahead = ledger();
    ahead.migrations.push({ version: '003', name: 'third', checksum: 'x', appliedAt: '2026-01-02' });
    expect(planProblem(buildPlan(files(), ahead), true)?.code).toBe('database_newer');
  });

  it('changes the plan hash when what would run changes', () => {
    const one = buildPlan(files(), ledger({ scripts: [] }));
    const two = buildPlan(files(), ledger({ migrations: [] }));
    expect(one.hash).not.toBe(two.hash);
  });

  it('refuses two migrations with the same number', () => {
    write('migrations/V002__clash.sql', 'SELECT 1;');
    expect(() => files()).toThrow(/number 002/);
    rmSync(join(dir, 'migrations/V002__clash.sql'));
  });

  it('reads the real files', () => {
    expect(readMigrationFiles(resolve(import.meta.dirname, '../../../../../db')).length).toBeGreaterThan(50);
  });
});
