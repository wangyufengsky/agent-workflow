import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  AppError,
  ASSISTANT_DIR,
  ASSISTANT_FILES_DIR,
  type AssistantFileDTO,
  ErrorCode,
  LOCAL_EXCEL_DIR,
  LOCAL_EXCEL_PREFIX,
} from '@aw/shared';
import { type OpencodeEvent, type OpencodeEventType, ToolCallStatus } from '../opencode/index.ts';

const FILE_WRITING_TOOLS: ReadonlySet<string> = new Set(['write', 'edit']);
const isLocalExcel = (path: string) => path.startsWith(LOCAL_EXCEL_PREFIX);
const insidePath = (path: string) => !path.startsWith('..') && !isAbsolute(path);

export type OutputWatch = {
  existed(path: string): boolean;
  changes(): { path: string }[];
};

/** 路径由模型或用户提供，访问已有文件和新建文件都要核实真实目录。 */
function within(dir: string, real: string) {
  return insidePath(relative(dir, real));
}

function listFiles(dir: string, prefix: string): AssistantFileDTO[] {
  if (!existsSync(dir) || !within(dir, realpathSync(dir))) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const absolutePath = join(entry.parentPath, entry.name);
      const stat = statSync(absolutePath);
      return { path: prefix + relative(dir, absolutePath), absolutePath, size: stat.size, modifiedAt: stat.mtimeMs };
    });
}

/** 会话产物与项目检出分离。受限表格的虚拟前缀只由本会话文件接口和同权限脚本解释。 */
export function createConversationFiles(dataDir: string, requireConversation: (id: string) => void) {
  // OpenCode 以真实路径匹配目录，macOS 的 /var 等别名也需要统一。
  const directory = join(realpathSync(dataDir), ASSISTANT_DIR);
  const root = join(directory, ASSISTANT_FILES_DIR);
  const localDir = (id: string) => join(realpathSync(dataDir), LOCAL_EXCEL_DIR, id);
  const filesDir = (id: string) => join(root, id);

  function files(id: string): AssistantFileDTO[] {
    requireConversation(id);
    return [...listFiles(filesDir(id), ''), ...listFiles(localDir(id), LOCAL_EXCEL_PREFIX)].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
  }

  return {
    directory,
    filesDir,
    files,
    isLocalExcel,
    isFilesDirectory: (path: string) => dirname(path) === root,
    remove(id: string) {
      rmSync(filesDir(id), { recursive: true, force: true });
      rmSync(localDir(id), { recursive: true, force: true });
    },
    outputIdentity(id: string) {
      const outputDirectory = filesDir(id);
      const dir = lstatSync(outputDirectory, { bigint: true, throwIfNoEntry: false });
      if (!dir?.isDirectory() || relative(outputDirectory, realpathSync(outputDirectory)) !== '')
        throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'Script output directory unavailable');
      return `${dir.dev}:${dir.ino}`;
    },
    // 只比较当前会话的两处产物目录。回合开始前就存在的路径才能标记为更新。
    watchOutputs(id: string): OutputWatch {
      const before = new Map(files(id).map((file) => [file.path, file]));
      return {
        existed: (path) => before.has(path),
        changes: () =>
          files(id)
            .filter(({ path, size, modifiedAt }) => {
              const old = before.get(path);
              return !old || old.size !== size || old.modifiedAt !== modifiedAt;
            })
            .map(({ path }) => ({ path })),
      };
    },
    // 原生相对路径从实际工作目录解析。已绑定工作区时，不能把仓库中同名文件当成产物。
    nativeOutput(
      id: string,
      directory: string,
      event: Extract<OpencodeEvent, { type: typeof OpencodeEventType.Tool }>,
    ) {
      if (event.status !== ToolCallStatus.Completed || !FILE_WRITING_TOOLS.has(event.tool)) return;
      const { filePath } = event.input;
      if (typeof filePath !== 'string') return;
      const dir = filesDir(id);
      const absolute = resolve(directory, filePath);
      if (!within(dir, absolute) || !existsSync(absolute)) return;
      const real = realpathSync(absolute);
      if (within(dir, real) && statSync(real).isFile()) return relative(dir, real);
    },
    /** 只打开本会话目录中的已有文件，拒绝经符号链接越界。 */
    fileOf(id: string, path: string): string {
      requireConversation(id);
      const local = isLocalExcel(path);
      const dir = local ? localDir(id) : filesDir(id);
      const absolutePath = resolve(dir, local ? path.slice(LOCAL_EXCEL_PREFIX.length) : path);
      if (!existsSync(absolutePath) || !within(dir, realpathSync(absolutePath)) || !statSync(absolutePath).isFile()) {
        throw new AppError(ErrorCode.ValidationFailed, `${path} is not a file of this conversation`, {
          issues: [{ path: ['path'], message: 'not a file of this conversation; call list_files' }],
        });
      }
      return absolutePath;
    },

    /** 39 §7.2。按真实父目录检查归属，重名自动加序号，保留已有文件。 */
    newFile(id: string, path: string, local = false): { path: string; absolutePath: string } {
      requireConversation(id);
      const dir = local ? localDir(id) : filesDir(id);
      if (local) mkdirSync(dir, { recursive: true });
      const wanted = resolve(dir, path);
      const outside = () =>
        new AppError(ErrorCode.ValidationFailed, `${path} is outside this conversation's files directory`, {
          issues: [{ path: ['file'], message: 'a path inside the files directory, such as report.docx' }],
        });
      const inside = relative(dir, wanted);
      if (inside === '' || !insidePath(inside) || isLocalExcel(inside.replaceAll('\\', '/'))) throw outside();
      // 先验证最接近目标的已有目录，再创建缺少的子目录。
      let existing = dirname(wanted);
      while (!existsSync(existing)) existing = dirname(existing);
      if (!within(dir, realpathSync(existing))) throw outside();
      mkdirSync(dirname(wanted), { recursive: true });
      const extension = extname(wanted);
      const stem = wanted.slice(0, wanted.length - extension.length);
      let absolutePath = wanted;
      // 无目标的符号链接也占用名称，不能被后续写入覆盖。
      for (let n = 2; lstatSync(absolutePath, { throwIfNoEntry: false }) !== undefined; n++) {
        absolutePath = `${stem} (${n})${extension}`;
      }
      return { path: (local ? LOCAL_EXCEL_PREFIX : '') + relative(dir, absolutePath), absolutePath };
    },
  };
}
