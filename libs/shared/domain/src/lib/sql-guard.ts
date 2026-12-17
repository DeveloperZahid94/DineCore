/**
 * First, friendly check of a statement typed in the platform SQL editor. It picks
 * the right path (read, or preview + confirm) and explains what is not allowed.
 * It is NOT the security boundary: the database role is (db/functions/R__80).
 */
export type SqlCheck = { kind: 'read'; sql: string } | { kind: 'write'; action: 'update' | 'delete' | 'truncate'; sql: string } | { kind: 'refused'; reason: string };

/** Replaces comments with spaces, and strings and quoted names with ~, keeping every position. */
function blank(sql: string): string {
  return sql.replace(
    // Backslash escapes exist only in E'…' strings, and $$ starts a string only outside a name (a$$ is a name).
    /--[^\n]*|\/\*[\s\S]*?\*\/|(?<![\p{L}\w$])[eE]'(?:''|\\[\s\S]|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|(?<![\p{L}\w$])\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/gu,
    (m) => m.replace(/[^\n]/g, m.startsWith('--') || m.startsWith('/*') ? ' ' : '~'),
  );
}

export function checkSql(input: string): SqlCheck {
  const refuse = (reason: string): SqlCheck => ({ kind: 'refused', reason });
  if (/\/\*(?:(?!\*\/)[\s\S])*\/\*/.test(input)) return refuse('Comments inside comments are not supported.');
  const end = blank(input).replace(/[\s;]+$/, '').length;
  const bare = blank(input).slice(0, end);
  const start = bare.search(/\S/);
  if (start < 0) return refuse('Type a statement first.');
  if (bare.includes(';')) return refuse('Run one statement at a time.');
  const sql = input.slice(start, end);
  const word = (/^[A-Za-z]+/.exec(bare.slice(start))?.[0] ?? '').toUpperCase();
  if (['SELECT', 'WITH', 'VALUES', 'TABLE', 'EXPLAIN'].includes(word)) return { kind: 'read', sql };
  if (word === 'TRUNCATE') {
    // A real TRUNCATE ignores the chosen restaurant and keeps no old values, so it runs as a DELETE of every row.
    const table = /^truncate\s+(?:table\s+)?(?!table$)([a-z_]\w*|"[a-z_]\w*")$/i.exec(sql)?.[1];
    if (!table) return refuse('TRUNCATE takes one table name and nothing else, for example: TRUNCATE reviews');
    return { kind: 'write', action: 'truncate', sql: `delete from ${table} where true` };
  }
  if (word === 'DROP') return refuse('DROP is never allowed here.');
  if (word !== 'UPDATE' && word !== 'DELETE') {
    return refuse(`${word || 'This'} is not allowed here. You can use SELECT, UPDATE, DELETE and TRUNCATE.`);
  }
  let depth = 0;
  let where = false;
  for (const m of bare.slice(start).matchAll(/[()]|\b(where|returning)\b/gi)) {
    if (m[0] === '(') depth++;
    else if (m[0] === ')') depth--;
    else if (depth === 0 && m[0].toLowerCase() === 'where') where = true;
    else if (depth === 0) return refuse('Leave out RETURNING: the affected rows are shown for you.');
    if (depth < 0) break;
  }
  if (depth !== 0) return refuse('The brackets do not match.');
  if (!where) return refuse(`${word} needs a WHERE, so that it cannot change every row by accident.${word === 'DELETE' ? ' To empty a whole table, use TRUNCATE.' : ''}`);
  return { kind: 'write', action: word === 'UPDATE' ? 'update' : 'delete', sql };
}
