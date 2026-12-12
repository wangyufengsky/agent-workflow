import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/** 同一地址分别保留最后访问与收藏时间；清空历史不改变收藏。 */
export const personalPages = sqliteTable(
  'personal_browser_pages',
  {
    bookmarked: integer('bookmarked', { mode: 'boolean' }).notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    at: integer('at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.bookmarked, t.url] })],
);
