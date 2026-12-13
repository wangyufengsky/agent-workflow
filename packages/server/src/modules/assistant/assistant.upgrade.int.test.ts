import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { deleteConversationOp, getConversationOp, listConfirmationsOp, listDelegationsOp } from '@aw/shared';
import { expect, it } from 'vitest';
import { createTestApp } from '../../../test/helpers/app.ts';
import { DATABASE_FILE, openDatabase } from '../../core/db/database.ts';

it('0073 的委派与历史确认升级后可读，删除只影响升级副本，旧库和文件可配套恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-delegation-upgrade-'));
  const migrations = join(dir, 'previous');
  await cp(fileURLToPath(new URL('../../../migrations/', import.meta.url)), migrations, { recursive: true });
  const journal = join(migrations, 'meta', '_journal.json');
  const previous: { entries: { idx: number }[] } = JSON.parse(await readFile(journal, 'utf8'));
  previous.entries = previous.entries.filter(({ idx }) => idx < 74);
  await writeFile(journal, JSON.stringify(previous));
  const backup = join(dir, 'backup');
  const file = join(backup, DATABASE_FILE);
  openDatabase(file, migrations).close();
  const raw = new DatabaseSync(file);
  try {
    raw.exec(`
      INSERT INTO assistant_conversations(id,title,created_at,updated_at) VALUES
        ('parent','历史讨论',1,1), ('child','核对订单',1,1);
      INSERT INTO assistant_delegations(id,parent_id,child_id,goal,expected,directory,role,agent,mode,created_at,finished_at,outcome,result,source_seq)
        VALUES ('job','parent','child','核对订单','确认金额','./','readonly','readonly','ask',1,2,'completed','金额相符',3);
      INSERT INTO assistant_confirmations(id,conversation_id,operation_id,input,status,result,created_at,resolved_at)
        VALUES ('approval','parent','decks.create','{}','confirmed','{"ok":true}',1,2);
      INSERT INTO assistant_mcp_grants(conversation_id,name,tools) VALUES ('parent','git','["status"]');
    `);
  } finally {
    raw.close();
  }
  await writeFile(join(backup, 'notes.txt'), '保留资料');
  const dataDir = join(dir, 'upgraded');
  await cp(backup, dataDir, { recursive: true });
  const app = await createTestApp({ dataDir });
  try {
    const { body } = await app.call(listDelegationsOp, { id: 'parent' });
    expect(body.items).toMatchObject([{ id: 'job', childId: 'child', result: '金额相符', outcome: 'completed' }]);
    expect((await app.call(listConfirmationsOp, { id: 'parent' })).body.items).toMatchObject([
      { id: 'approval', result: { ok: true } },
    ]);
    const db = new DatabaseSync(join(dataDir, DATABASE_FILE), { readOnly: true });
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(db.prepare('SELECT tools FROM assistant_mcp_grants').get()?.tools).toBe('["status"]');
      expect(db.prepare('SELECT source_seq FROM assistant_delegations').get()?.source_seq).toBe(3);
    } finally {
      db.close();
    }
    expect((await app.call(deleteConversationOp, { id: 'parent' })).status).toBe(204);
    expect((await app.call(getConversationOp, { id: 'child' })).body.delegationParentId).toBe('parent');
  } finally {
    await app.close();
  }
  const restored = join(dir, 'restored');
  await cp(backup, restored, { recursive: true });
  const restoredFile = join(restored, DATABASE_FILE);
  openDatabase(restoredFile, migrations).close();
  const old = new DatabaseSync(restoredFile, { readOnly: true });
  try {
    expect(old.prepare('SELECT result FROM assistant_delegations WHERE parent_id=?').get('parent')?.result).toBe(
      '金额相符',
    );
    expect(await readFile(join(restored, 'notes.txt'), 'utf8')).toBe('保留资料');
  } finally {
    old.close();
  }
});
