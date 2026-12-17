import { checkSql } from './sql-guard';

const kind = (s: string) => checkSql(s).kind;

describe('checkSql', () => {
  it('lets one query through and drops the closing semicolon', () => {
    expect(checkSql('  select * from users ; ')).toEqual({ kind: 'read', sql: 'select * from users' });
    expect(kind("select ';' as a, \"x;y\" from t -- ; drop")).toBe('read');
    expect(kind('/* hi; */ WITH x AS (select 1) select * from x')).toBe('read');
  });

  it('keeps a statement that ends in quoted text, and drops a closing comment', () => {
    for (const s of ["select * from users where role_code = 'owner'", 'select id as "My id"', 'select $$x$$', "delete from reviews where id = '1'"])
      expect(checkSql(`${s} ;`)).toMatchObject({ sql: s });
    expect(checkSql("select 'a' -- note")).toEqual({ kind: 'read', sql: "select 'a'" });
    expect(kind("delete from reviews where'x'='x'")).toBe('write');
  });

  it('treats UPDATE and DELETE as writes only with a WHERE of their own', () => {
    expect(kind("update users set full_name='A' where id='1'")).toBe('write');
    expect(kind('DELETE FROM reviews WHERE rating < 2')).toBe('write');
    expect(kind('delete from reviews')).toBe('refused');
    expect(kind("update users set full_name='where'")).toBe('refused');
    expect(kind('update users set full_name=(select name from tenants where id is null)')).toBe('refused');
    expect(kind('delete from reviews -- where true')).toBe('refused');
  });

  it('turns TRUNCATE of one table into a DELETE of every row, so scope, limits and old values still apply', () => {
    expect(checkSql('TRUNCATE reviews;')).toEqual({ kind: 'write', action: 'truncate', sql: 'delete from reviews where true' });
    expect(checkSql('truncate table "reviews"')).toEqual({ kind: 'write', action: 'truncate', sql: 'delete from "reviews" where true' });
    for (const s of ['truncate', 'truncate table', 'truncate a, b', 'truncate a cascade', 'truncate a restart identity', 'truncate core.users', 'truncate a; drop table b', 'truncate "a"" where x"'])
      expect(kind(s)).toBe('refused');
  });

  it('never allows DROP', () => {
    for (const s of ['drop table users', 'DROP  TABLE IF EXISTS users cascade', '/* x */ drop schema core', 'drop database dinecore'])
      expect(checkSql(s)).toEqual({ kind: 'refused', reason: 'DROP is never allowed here.' });
  });

  it.each(['alter table users add x int', 'create table x(a int)', 'insert into t values (1)',
    'grant select on t to public', 'set role x', 'do $$ begin end $$', '', ' -- nothing', ';'])('refuses: %s', (s) => expect(kind(s)).toBe('refused'));

  it('refuses several statements, however they are hidden', () => {
    expect(kind('select 1; drop table users')).toBe('refused');
    expect(kind("select '''' ; delete from users where true")).toBe('refused');
    expect(kind('select $a$ ; $a$ ; select 2')).toBe('refused');
    expect(kind("select '\\' ; drop table users --'")).toBe('refused');
    expect(kind("select E'\\' ; x'")).toBe('read');
    expect(kind('select a$$ ; drop table b; select a$$')).toBe('refused');
    expect(kind('delete from a /* /* */ where true */')).toBe('refused');
    expect(kind('delete from a where true) select 1; drop view b; with w as (delete from a where true')).toBe('refused');
    expect(kind('delete from a where true) select 1 from (select 1')).toBe('refused');
  });
});
