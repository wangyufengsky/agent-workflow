import { OPENCODE_SUPPORTED_RANGE, OPENCODE_VERSION, type Platform } from '@aw/shared';

/** Install commands and examples differ by operating system (17 §3.7). */
type PerPlatform = Record<Platform, string>;

export const ONBOARDING_COPY = {
  title: '欢迎使用 Agent Workflow',
  lede: '开始之前，先确认这台电脑上的开发环境。',
  environmentTitle: '开发环境',
  environmentLede: '本应用用到的 Git、opencode 与模型在这台电脑上是否就绪。',
  recheck: '重新检测',
  ready: '已就绪',
  notReady: '未就绪',
  git: {
    title: 'Git',
    installed: (version: string) => `已安装 ${version}`,
    tooOld: (version: string, min: string) =>
      `已安装 ${version}，版本过低：需要 ${min} 或以上（合并、推送与工作区列表会失败）。请升级 Git 后重新检查。`,
    missing: {
      darwin: '没有找到 Git。安装 Xcode 命令行工具即可获得：',
      win32: '没有找到 Git for Windows（本应用需要其中的 Git Bash）。在终端安装：',
      linux: '没有找到 Git。在终端安装：',
    } satisfies PerPlatform,
    fix: {
      darwin: 'xcode-select --install',
      win32: 'winget install --id Git.Git -e',
      linux: 'sudo apt install git',
    } satisfies PerPlatform,
  },
  opencode: {
    title: 'opencode',
    connected: '已连接',
    service: (address: string, version: string) => `${address} · v${version}`,
    ok: (version: string, path: string) => `已安装 ${version}（${path}）`,
    missing: `没有找到 opencode（本应用支持 ${OPENCODE_SUPPORTED_RANGE}）。在终端安装推荐的版本：`,
    mismatch: (version: string) =>
      `已安装的版本是 ${version}，本应用支持 ${OPENCODE_SUPPORTED_RANGE}。在终端安装推荐的版本：`,
    fix: `npm install -g opencode-ai@${OPENCODE_VERSION}`,
    choosePath: '已安装在其他位置？填写 opencode 可执行文件的路径：',
    pathPlaceholder: {
      darwin: '/usr/local/bin/opencode',
      win32: 'C:\\Users\\你\\AppData\\Roaming\\npm\\opencode.cmd',
      linux: '/home/你/.opencode/bin/opencode',
    } satisfies PerPlatform,
    usePath: '使用此路径',
  },
  models: {
    title: '可用的模型',
    pendingBadge: '启动后检测',
    pending: '启动 opencode 后检测；如果还没登录模型提供方，请在终端运行：',
    available: (n: number) => `${n} 个模型可用`,
    noContext: (n: number) =>
      `其中 ${n} 个没有声明上下文长度（provider 配置里的 limit.context），opencode 不会自动压缩对话，较长的任务可能失败。运行环境页里有标注。`,
    none: '还没有可用的模型。在终端登录一个模型提供方：',
    fix: 'opencode auth login',
  },
  credentials: {
    title: '凭据存储',
    available: '系统密钥服务可加密保存 OpenCode 服务密码、托管平台令牌和数据库密码。',
    unavailableBadge: '不可用',
    lockedBadge: '已锁定',
    unavailable:
      '系统密钥服务不可用，暂时无法保存 OpenCode 服务密码、托管平台令牌和数据库密码。请启用密钥服务后重启应用。',
    fix: {
      darwin: null,
      win32: null,
      linux: 'sudo apt install gnome-keyring',
    } satisfies Record<Platform, string | null>,
    orMasterPassword: '也可以设置主密码，由应用加密保存凭据。',
    masterPasswordHint: (min: number) =>
      `至少 ${min} 个字符。每次启动应用后输入一次。忘记后只能重置，并重新填写令牌与密码。`,
    password: '主密码',
    confirmPassword: '再输入一次',
    mismatch: '两次输入不一致。',
    setup: '设置主密码',
    setupDone: '已设置主密码',
    unlocked: '服务密码、令牌和数据库密码由主密码保护，本次启动已解锁。',
    unlockedWithSystem: '新凭据由系统密钥服务保存。以前用主密码保存的凭据已解锁。',
    locked: '输入主密码后才能使用已保存的服务密码、令牌和数据库密码。每次启动需解锁一次。',
    unlock: '解锁',
    unlockDone: '已解锁',
    lockedBanner: '本次启动还没有解锁。使用已保存的 OpenCode 服务密码、托管平台令牌或数据库密码前，请先输入主密码。',
    unlockedRetry: '已解锁，请再试一次。',
    change: '修改主密码',
    currentPassword: '当前主密码',
    newPassword: '新主密码',
    changeDone: '已修改主密码',
    cancel: '取消',
    forgot: '忘记主密码',
    resetTitle: '重置主密码？',
    resetBody:
      '这会清除用主密码保存的 OpenCode 服务密码、托管平台令牌和数据库密码。设置新主密码后，需要重新填写这些凭据。',
    reset: '清除并重置',
    resetDone: '已重置主密码，请重新填写令牌与密码',
  },
  copyCommand: '复制命令',
  copied: '已复制',
  addFirstProject: '添加第一个项目',
  addFirstProjectHint: '选择一个本地 Git 仓库的根目录。AI 会在独立的分支和工作区里改代码，不会碰你当前的工作区。',
  envNotReady: '添加项目需要可用的 Git。请完成上面的 Git 检测。',
  projectFirst: '可以先添加项目，查看文件和变更。若模型配置在仓库里，请在新建开发对话时核对并信任项目配置。',
} as const;
