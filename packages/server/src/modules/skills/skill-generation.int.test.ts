import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AssistantPage,
  cancelSkillGenerationOp,
  createConversationOp,
  createSkillOp,
  ErrorCode,
  exportSkillOp,
  generateSkillOp,
  getModelSlotsOp,
  getSkillVersionOp,
  listSkillsOp,
  McpToolName,
  PermissionDecision,
  PermissionMode,
  previewSkillOp,
  replyAssistantPermissionOp,
  ServerEventType,
  sendAssistantMessageOp,
  updateSkillOp,
} from '@aw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { script } from '../../../test/fakes/fake-opencode.ts';
import { createTestApp, type TestApp } from '../../../test/helpers/app.ts';
import { waitForEvent } from '../../../test/helpers/events.ts';

const name = 'make-example';
const path = 'scripts/report.cjs';
const source = '---\nname: make-example\ndescription: 用模板生成报告\n---\n用 scripts/report.cjs 生成测试结果。';
const files = [
  { path: 'SKILL.md', content: source },
  { path: 'references/example.txt', content: '样例' },
  { path: 'templates/template.txt', content: '报告：' },
  { path: 'tests/expected.txt', content: '报告：样例' },
  {
    path,
    content: `const fs=require('node:fs')
const report=fs.readFileSync('templates/template.txt','utf8')+fs.readFileSync('references/example.txt','utf8')
if(report!==fs.readFileSync('tests/expected.txt','utf8'))throw new Error('test failed')
fs.writeFileSync(require('node:path').join(process.env.AW_OUTPUT_DIR,'report.txt'),report)`,
  },
];
let t: TestApp;
beforeEach(async () => {
  t = await createTestApp();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});
const request = () => ({
  requestId: randomUUID(),
  materials: ['生成报告'],
  instruction: '请带上样例',
});
async function run(skillId: string) {
  const {
    body: { id },
  } = await t.call(createConversationOp, { permissionMode: PermissionMode.Ask });
  const requested = waitForEvent(
    t.app.events,
    ServerEventType.AssistantUpdated,
    (c) => c.id === id && c.pendingPermissions.length === 1,
  );
  t.fake.enqueue(
    script().callAppTool(McpToolName.UserSkill, { action: 'run', name, path, args: [], interpreter: 'node' }),
  );
  expect(
    (
      await t.call(sendAssistantMessageOp, {
        id,
        text: '执行样例',
        skillIds: [skillId],
        context: { page: AssistantPage.Home, params: {} },
      })
    ).status,
  ).toBe(200);
  const permission = (await requested).pendingPermissions[0];
  if (!permission) throw new Error('No permission');
  expect(permission.patterns.join(' ')).toContain(path);
  expect(() => t.app.services.assistant.fileOf(id, 'report.txt')).toThrow(
    expect.objectContaining({ code: ErrorCode.ValidationFailed }),
  );
  const done = waitForEvent(t.app.events, ServerEventType.AssistantUpdated, (c) => c.id === id && !c.busy);
  await t.call(replyAssistantPermissionOp, {
    id,
    permissionId: permission.permissionId,
    reply: PermissionDecision.Once,
  });
  await done;
  expect(readFileSync(t.app.services.assistant.fileOf(id, 'report.txt'), 'utf8')).toBe('报告：样例');
}
it('只将选中的脱敏材料交给文档处理器，模型不能从目录读取对话或项目', async () => {
  const model = vi.spyOn(t.fake, 'promptDocument').mockResolvedValue(JSON.stringify({ files }));
  const input = {
    ...request(),
    materials: [
      '核对 templates/template.txt',
      '{"Authorization":"Bearer xxxxx","cookie":"id=secret-value"}',
      'API_KEY=private-value',
      '/Users/demo/name.md',
      'C:\\Users\\private\\note',
      'https://u:p@example.org/path?token=secret-value',
    ],
    instruction: '请检查 token=private-value',
  };
  const result = await t.call(generateSkillOp, input);
  expect(result.status).toBe(200);
  const call = model.mock.calls[0]?.[0];
  expect(call?.text).toContain('templates/template.txt');
  expect(call?.text).not.toMatch(/xxxxx|secret-value|private-value|Users|u:p|name.md/);
  expect(call?.text).not.toContain(input.requestId);
  expect(call?.directory).not.toBe(t.dataDir);
  expect((await t.call(listSkillsOp, {})).body.items).toEqual([]);
});
it('生成多文件草稿不覆盖原包；编辑确认后两次独立授权，换数据目录重导入 ZIP 仍可运行同一案例', async () => {
  const old = await t.call(createSkillOp, { source: source.replace('生成测试结果', '旧版') });
  vi.spyOn(t.fake, 'promptDocument').mockResolvedValue(`\`\`\`json\n${JSON.stringify({ files })}\n\`\`\``);
  const draft = await t.call(generateSkillOp, request());
  expect(draft.body.files).toHaveLength(4);
  expect((await t.call(listSkillsOp, {})).body.items).toMatchObject([{ id: old.body.id, version: 1 }]);
  const edited = `${draft.body.source}\n检查 tests/expected.txt`;
  const saved = await t.call(updateSkillOp, {
    id: old.body.id,
    baseVersion: 1,
    source: edited,
    files: draft.body.files,
  });
  expect(saved.body.version).toBe(2);
  await run(old.body.id);
  const archive = await t.call(exportSkillOp, { id: old.body.id, version: 2 });
  expect(archive.body.filename).toBe(`${name}-v2.zip`);
  expect((await t.call(getSkillVersionOp, { id: old.body.id, version: 1 })).body).toMatchObject({
    source: source.replace('生成测试结果', '旧版'),
    files: [],
    versions: [2, 1],
  });
  await t.close();
  const previous = t.dataDir;
  t = await createTestApp();
  expect(t.dataDir).not.toBe(previous);
  const checked = (await t.call(previewSkillOp, { input: archive.body })).body.items[0];
  if (!checked) throw new Error('Missing Skill');
  expect(checked.source).toBe(edited);
  expect(checked.files).toEqual(expect.arrayContaining(draft.body.files));
  expect((await t.call(listSkillsOp, {})).body.items).toEqual([]);
  const savedAgain = await t.call(createSkillOp, { source: checked.source, files: checked.files });
  await run(savedAgain.body.id);
  expect(existsSync(join(previous, 'skills', old.body.id, '2', path))).toBe(true);
});
it('生成说明以单份完整草稿为交付，输出截断时原样失败并释放名额', async () => {
  const truncated = JSON.stringify({ files }).slice(0, -1);
  const model = vi.spyOn(t.fake, 'promptDocument').mockResolvedValue(truncated);
  const result = await t.call(generateSkillOp, request());
  expect(result.status).toBe(422);
  expect(result.body).toMatchObject({ error: { code: ErrorCode.SkillGenerationInvalid } });
  expect(model).toHaveBeenCalledTimes(1);
  expect((await t.call(listSkillsOp, {})).body.items).toEqual([]);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
  const system = model.mock.calls[0]?.[0].system;
  expect(system).toContain('SKILL.md');
  expect(system).toContain('references/');
  expect(system).toContain('templates/');
  expect(system).toContain('scripts/');
  expect(system).toMatch(/example.*expected output/i);
});
it('错误或取消不留包、不占用模型额度', async () => {
  const model = vi
    .spyOn(t.fake, 'promptDocument')
    .mockResolvedValueOnce('not JSON')
    .mockResolvedValueOnce(JSON.stringify({ files: [...files, { path: '../bad', content: 'x' }] }));
  expect((await t.call(generateSkillOp, request())).body).toMatchObject({
    error: { code: ErrorCode.SkillGenerationInvalid },
  });
  expect((await t.call(generateSkillOp, request())).status).toBeGreaterThanOrEqual(400);
  const started = Promise.withResolvers<void>();
  model.mockImplementationOnce(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve();
      }),
  );
  const input = request();
  const pending = t.call(generateSkillOp, input);
  await started.promise;
  expect((await t.call(cancelSkillGenerationOp, { requestId: input.requestId })).status).toBe(204);
  expect((await pending).status).toBeGreaterThanOrEqual(400);
  expect((await t.call(listSkillsOp, {})).body.items).toEqual([]);
  expect((await t.call(getModelSlotsOp, {})).body.inUse).toBe(0);
});
