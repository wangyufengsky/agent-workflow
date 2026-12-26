import { AppError, DB_READ_ONLY_STATEMENTS, DbType, ErrorCode } from '@aw/shared';

/** How a database family writes SQL: quoting, comments, and which statements are read-only (24 §4). */
const SqlDialect = {
  Mysql: 'mysql',
  Postgres: 'postgres',
  Tsql: 'tsql',
  Clickhouse: 'clickhouse',
  Oracle: 'oracle',
} as const;
type SqlDialect = (typeof SqlDialect)[keyof typeof SqlDialect];

const SQL_DIALECT = {
  [DbType.Mysql]: SqlDialect.Mysql,
  [DbType.Goldendb]: SqlDialect.Mysql,
  [DbType.Postgresql]: SqlDialect.Postgres,
  [DbType.Opengauss]: SqlDialect.Postgres,
  [DbType.Sqlserver]: SqlDialect.Tsql,
  [DbType.Clickhouse]: SqlDialect.Clickhouse,
  [DbType.Oracle]: SqlDialect.Oracle,
} as const satisfies Record<DbType, SqlDialect>;

/**
 * T-SQL words that write, run code, change the session or the transaction, or lock (24 §4.3). T-SQL needs no
 * semicolon between statements, so a second statement can only be found by its keyword; most of these are reserved
 * words, which an identifier can use only quoted (and quoted text is blanked before matching).
 */
const TSQL_FORBIDDEN_WORDS = [
  'INTO',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'TRUNCATE',
  'DROP',
  'CREATE',
  'ALTER',
  'ADD',
  'EXEC',
  'EXECUTE',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVE',
  'TRAN',
  'TRANSACTION',
  'GRANT',
  'REVOKE',
  'DENY',
  'USE',
  'SET',
  'DECLARE',
  'KILL',
  'SHUTDOWN',
  'BACKUP',
  'RESTORE',
  'DBCC',
  'BULK',
  'RECONFIGURE',
  'CHECKPOINT',
  'SETUSER',
  'REVERT',
  'OPENROWSET',
  'OPENQUERY',
  'OPENDATASOURCE',
  'WRITETEXT',
  'UPDATETEXT',
  'RECEIVE',
  'SEND',
  'CONVERSATION',
  'ENABLE',
  'DISABLE',
  'UPDLOCK',
  'XLOCK',
  'HOLDLOCK',
  'TABLOCK',
  'TABLOCKX',
] as const;

/** The first keyword a statement may have comes from `DB_READ_ONLY_STATEMENTS`, by connection type. */
type DialectRules = {
  /** Clauses that still write or lock, matched on the statement with quoted text and comments removed. */
  forbidden: readonly RegExp[];
  /** Opening character of quoted text (strings and identifiers) → its closing character. */
  quotes: Readonly<Record<string, string>>;
  /** Quotes inside which a backslash escapes the next character. */
  backslashQuotes: string;
  /** Whether `/* … *\/` comments nest. */
  nestedComments: boolean;
  isLineComment(sql: string, i: number): boolean;
};

const RULES: Record<SqlDialect, DialectRules> = {
  [SqlDialect.Clickhouse]: {
    forbidden: [/\b(INTO|SETTINGS)\b/i],
    quotes: { "'": "'", '"': '"', '`': '`' },
    backslashQuotes: '\'"`',
    nestedComments: true,
    isLineComment: (sql, i) => sql[i] === '#' || sql.startsWith('--', i),
  },
  [SqlDialect.Mysql]: {
    // `SELECT … INTO OUTFILE` writes a server file and `INTO` sets variables; locking reads hold row locks.
    forbidden: [/\bINTO\b/i, /\bFOR\s+(UPDATE|SHARE)\b/i, /\bLOCK\s+IN\s+SHARE\s+MODE\b/i],
    quotes: { "'": "'", '"': '"', '`': '`' },
    backslashQuotes: `'"`,
    nestedComments: false,
    // `--` starts a comment only when followed by whitespace.
    isLineComment: (sql, i) => sql[i] === '#' || (sql.startsWith('--', i) && /\s/.test(sql[i + 2] ?? ' ')),
  },
  [SqlDialect.Postgres]: {
    // `SELECT … INTO` creates a table.
    forbidden: [/\bINTO\b/i, /\bFOR\s+(NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b/i],
    quotes: { "'": "'", '"': '"' },
    // Only E'…' strings know backslash escapes; they are found by the `E` before the quote (`codeOf`).
    backslashQuotes: '',
    nestedComments: true,
    isLineComment: (sql, i) => sql.startsWith('--', i),
  },
  [SqlDialect.Tsql]: {
    forbidden: [new RegExp(`\\b(${TSQL_FORBIDDEN_WORDS.join('|')})\\b`, 'i')],
    quotes: { "'": "'", '"': '"', '[': ']' },
    backslashQuotes: '',
    nestedComments: true,
    isLineComment: (sql, i) => sql.startsWith('--', i),
  },
  [SqlDialect.Oracle]: {
    // `SELECT … INTO` writes variables; row locks and sequence advancement outlive a read-only transaction.
    forbidden: [/\bINTO\b/i, /\bFOR\s+(UPDATE|SHARE)\b/i, /\bNEXTVAL\b/i, /\bNEXT\s+VALUE\b/i],
    quotes: { "'": "'", '"': '"' },
    backslashQuotes: '',
    nestedComments: false,
    isLineComment: (sql, i) => sql.startsWith('--', i),
  },
};

const reject = (reason: string, details: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.DbQueryRejected, reason, details);

/** Index after quoted text opened at `i`; optionally a doubled closing character stands for itself. */
function quotedEnd(sql: string, i: number, close: string, backslash: boolean, doubledClose = true): number {
  let j = i + 1;
  while (j < sql.length) {
    if (backslash && sql[j] === '\\') j += 2;
    else if (doubledClose && sql[j] === close && sql[j + 1] === close) j += 2;
    else if (sql[j] === close) return j + 1;
    else j += 1;
  }
  throw reject('Unterminated quoted text');
}

/** Index after the `/* … *\/` comment opened at `i`. */
function blockCommentEnd(sql: string, i: number, nested: boolean): number {
  if (!nested) {
    const end = sql.indexOf('*/', i + 2);
    if (end === -1) throw reject('Unterminated comment');
    return end + 2;
  }
  let depth = 0;
  let j = i;
  while (j < sql.length) {
    if (sql.startsWith('/*', j)) {
      depth += 1;
      j += 2;
    } else if (sql.startsWith('*/', j)) {
      depth -= 1;
      j += 2;
      if (depth === 0) return j;
    } else j += 1;
  }
  throw reject('Unterminated comment');
}

/** PostgreSQL's `$tag$ … $tag$` string opened at `i`, or undefined (`$1` is a parameter, `a$b` an identifier). */
function dollarQuoteEnd(sql: string, i: number): number | undefined {
  if (/[\w$]/.test(sql[i - 1] ?? ' ')) return undefined;
  const tag = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i))?.[0];
  if (tag === undefined) return undefined;
  const end = sql.indexOf(tag, i + tag.length);
  if (end === -1) throw reject('Unterminated quoted text');
  return end + tag.length;
}

/**
 * Oracle's alternative quoted string (`q'[…]'`, `nq'!…!'`) opened at `i`, or undefined. Plain single/double quotes
 * and their prefixes (`N'…'`) are handled by the normal quote scanner.
 */
function oracleQuoteEnd(sql: string, i: number): number | undefined {
  if (/[\w$#]/.test(sql[i - 1] ?? ' ')) return undefined;
  const match = /^(?:nq|q)'/i.exec(sql.slice(i));
  if (match === null) return undefined;
  const delimiterIndex = i + match[0].length;
  const codePoint = sql.codePointAt(delimiterIndex);
  if (codePoint === undefined) throw reject('Unterminated quoted text');
  const delimiter = String.fromCodePoint(codePoint);
  if ([' ', '\t', '\r', '\n'].includes(delimiter)) throw reject('Unterminated quoted text');
  const closing = `${{ '[': ']', '(': ')', '{': '}', '<': '>' }[delimiter] ?? delimiter}'`;
  const end = sql.indexOf(closing, delimiterIndex + delimiter.length);
  if (end === -1) throw reject('Unterminated quoted text');
  return end + closing.length;
}

type SqlCode = { code: string; lastCodeIndex: number };

/**
 * The statement's code with quoted text and comments blanked out, so keywords and semicolons inside them do not count.
 * Line comments end at `\r` as well as `\n`: seeing more code than the server does only rejects more. MySQL executes
 * the content of `/*! … *\/` comments, so those are rejected.
 */
function codeOf(sql: string, dialect: SqlDialect): SqlCode {
  const rules = RULES[dialect];
  let code = '';
  let lastCodeIndex = -1;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] ?? '';
    const close = rules.quotes[c];
    const dollarEnd = dialect === SqlDialect.Postgres && c === '$' ? dollarQuoteEnd(sql, i) : undefined;
    const oracleEnd = dialect === SqlDialect.Oracle ? oracleQuoteEnd(sql, i) : undefined;
    if (close !== undefined) {
      const escapeString = dialect === SqlDialect.Postgres && /(^|[^\w$])[Ee]$/.test(sql.slice(0, i));
      const oracleDoubleQuote = dialect === SqlDialect.Oracle && c === '"';
      const start = i;
      i = quotedEnd(
        sql,
        start,
        close,
        rules.backslashQuotes.includes(c) || (c === "'" && escapeString),
        !oracleDoubleQuote,
      );
      if (oracleDoubleQuote) {
        // Oracle double-quoted identifiers cannot escape `"` with `""`.
        const identifier = sql.slice(start + 1, i - 1);
        code += identifier === 'NEXTVAL' && code.trimEnd().endsWith('.') ? ' NEXTVAL ' : ' ? ';
      } else {
        code += ' ? ';
      }
    } else if (dollarEnd !== undefined) {
      i = dollarEnd;
      code += ' ? ';
    } else if (oracleEnd !== undefined) {
      i = oracleEnd;
      code += ' ? ';
    } else if (sql.startsWith('/*', i)) {
      if (dialect === SqlDialect.Mysql && sql[i + 2] === '!') throw reject('Executable comments are not allowed');
      i = blockCommentEnd(sql, i, rules.nestedComments);
      code += ' ';
    } else if (rules.isLineComment(sql, i)) {
      const end = sql.slice(i).search(/[\r\n]/);
      i = end === -1 ? sql.length : i + end + 1;
      code += ' ';
    } else {
      code += c;
      if (!/\s/.test(c)) lastCodeIndex = i;
      i += 1;
    }
  }
  return { code, lastCodeIndex };
}

/**
 * The statement-level half of the read-only guarantee (12 §6.11, 24 §4): exactly one statement (a trailing semicolon
 * is allowed), starting with one of the dialect's read-only keywords, without clauses that write or lock. The driver
 * adds the other half: one statement per request, a read-only (or rolled back) transaction, row and time limits.
 * Returns SQL the driver can execute; Oracle's driver does not accept a trailing semicolon, so it is removed there.
 */
export function assertReadOnlySql(sql: string, type: DbType): string {
  const dialect = SQL_DIALECT[type];
  const rules = RULES[dialect];
  const { code: rawCode, lastCodeIndex } = codeOf(sql, dialect);
  const trimmed = rawCode.trim();
  const code = trimmed.replace(/;\s*$/, '');
  if (code.includes(';')) throw reject('Only one statement is allowed');
  const allowed: readonly string[] = DB_READ_ONLY_STATEMENTS[type];
  const first = /^[\s(]*([A-Za-z]+)/.exec(code)?.[1]?.toUpperCase();
  if (first === undefined || !allowed.includes(first)) {
    throw reject(`Only ${allowed.join(', ')} statements are allowed`, { keyword: first ?? null });
  }
  for (const pattern of rules.forbidden) {
    const clause = pattern.exec(code)?.[0];
    if (clause !== undefined) throw reject('The statement writes or locks', { clause });
  }
  if (dialect === SqlDialect.Oracle && trimmed.endsWith(';') && sql[lastCodeIndex] === ';') {
    return `${sql.slice(0, lastCodeIndex)}${sql.slice(lastCodeIndex + 1)}`;
  }
  return sql;
}
