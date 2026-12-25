import { AppError, ErrorCode } from '@aw/shared';

// key 是已校验的真实目录。多个开发会话可能各自登记了同一目录，不能用 workspaceId 排队。
export function createWorkspaceWrites(publish: (id: string) => void) {
  const entries = new Map<string, { directory: string; grant?: () => void }>();
  // 回合停止和 Git 进程退出可能不同步。正在落盘的命令结束后，才可以把目录交给下一位。
  const pinned = new Map<string, { directory: string; releaseRequested: boolean }>();
  function waiting(directory: string) {
    return Array.from(entries).filter(([, item]) => item.directory === directory);
  }
  function holder(directory: string) {
    for (const [id, item] of entries) if (item.directory === directory) return id;
  }
  function release(id: string) {
    const inflight = pinned.get(id);
    if (inflight) {
      inflight.releaseRequested = true;
      return;
    }
    const item = entries.get(id);
    if (!item) return;
    const first = holder(item.directory) === id;
    entries.delete(id);
    if (!first) return;
    const [next, ...rest] = waiting(item.directory);
    if (!next) return;
    for (const [other] of rest) publish(other);
    // 先让原请求结束发布。移交前可能已取消、删除，或运行时断开。
    queueMicrotask(() => {
      if (entries.get(next[0]) === next[1]) next[1].grant?.();
    });
  }
  return {
    holder,
    owner(id: string) {
      const entry = entries.get(id);
      return entry && holder(entry.directory);
    },
    pin(id: string, directory: string) {
      if (holder(directory) !== id || pinned.has(id))
        throw new AppError(ErrorCode.AssistantWorkspaceBusy, 'Directory is in use');
      const lease = { directory, releaseRequested: false };
      pinned.set(id, lease);
      return () => {
        if (pinned.get(id) !== lease) return;
        pinned.delete(id);
        if (lease.releaseRequested) release(id);
      };
    },
    executing(directory: string) {
      const id = holder(directory);
      return id !== undefined && pinned.has(id);
    },
    claim(id: string, directory: string, grant?: () => void) {
      if (pinned.has(id)) throw new AppError(ErrorCode.AssistantWorkspaceBusy, 'A previous command is still finishing');
      const ownerId = holder(directory);
      if (ownerId && !grant)
        throw new AppError(ErrorCode.AssistantWorkspaceBusy, 'Another conversation is writing to this directory', {
          ownerId,
        });
      entries.set(id, { directory, ...(grant && { grant }) });
      return ownerId === undefined;
    },
    release,
    clear() {
      for (const id of entries.keys()) {
        const lease = pinned.get(id);
        if (lease) lease.releaseRequested = true;
        else entries.delete(id);
      }
    },
  };
}
export type WorkspaceWrites = ReturnType<typeof createWorkspaceWrites>;
