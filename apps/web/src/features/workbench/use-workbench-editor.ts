import { ErrorCode } from '@aw/shared';
import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { ApiError } from '../../api/client.ts';
import { createDebouncedSaver, type DebouncedSaver } from './debounced-save.ts';

export function isEditConflict(error: unknown) {
  return (
    error instanceof ApiError &&
    (error.code === ErrorCode.WorkbenchEditConflict || error.code === ErrorCode.WorkbenchReportFinalized)
  );
}

/** 每种编辑器只保留尚未确认的输入。按记录排队，切页不会中断请求或把结果交给另一条记录。 */
export function createWorkbenchEditor<Row extends { updatedAt: number }, Input>() {
  type Draft = {
    value: Input;
    updatedAt: number;
    saver: DebouncedSaver<void>;
    request?: Promise<Row | undefined> | undefined;
    error?: unknown;
  };
  const useDrafts = create<Record<string, Draft | undefined>>(() => ({}));

  return function useEditor(
    key: string,
    row: Row | undefined,
    save: (value: Input, updatedAt: number) => Promise<Row>,
  ) {
    const draft = useDrafts((state) => state[key]);
    const current = () => useDrafts.getState()[key];
    function put(next: Draft | undefined) {
      if (next) useDrafts.setState({ [key]: next });
      else useDrafts.setState(({ [key]: _saved, ...others }) => others, true);
    }
    // 保存属于原记录。等保存后才执行的页面操作，还要区分离开再返回的两次访问。
    const active = useRef<{ key: string } | null>(null);
    useEffect(() => {
      active.current = { key };
      return () => {
        active.current = null;
        useDrafts.getState()[key]?.saver.flush();
      };
    }, [key]);

    async function write(sent: Draft) {
      let saved: Row;
      try {
        saved = await save(sent.value, sent.updatedAt);
      } catch (error) {
        const latest = current();
        if (latest?.saver !== sent.saver) return;
        // 过期稿必须由用户核对后再提交。其他失败只阻止失败的那次输入。
        if (isEditConflict(error) || latest.value === sent.value) {
          latest.saver.cancel();
          put({ ...latest, request: undefined, error });
        } else {
          put({ ...latest, request: undefined });
          if (!latest.saver.isPending()) submit();
        }
        return;
      }
      const latest = current();
      if (latest?.saver !== sent.saver) return;
      if (latest.value === sent.value) {
        latest.saver.cancel();
        put(undefined);
      } else {
        put({ ...latest, updatedAt: saved.updatedAt, request: undefined });
        if (!latest.saver.isPending()) submit();
      }
      return saved;
    }

    function submit() {
      const pending = current();
      if (pending && !pending.request && !pending.error) put({ ...pending, request: write(pending) });
    }

    function edit(value: Input) {
      if (!row) return;
      const previous = current();
      const saver = previous?.saver ?? createDebouncedSaver<void>(submit);
      const conflict = isEditConflict(previous?.error);
      put({
        value,
        updatedAt: previous?.updatedAt ?? row.updatedAt,
        saver,
        request: previous?.request,
        error: conflict ? previous?.error : undefined,
      });
      if (!conflict) saver.schedule();
    }

    function retry() {
      const pending = current();
      if (!pending || !row) return;
      const updatedAt = isEditConflict(pending.error) ? row.updatedAt : pending.updatedAt;
      put({ ...pending, updatedAt, error: undefined });
      submit();
    }

    /** 只等待当前编辑器。保存结束前继续输入时，还要等新稿写入。 */
    async function afterSave(continueWith: (saved: Row, stillHere: boolean) => void) {
      const visit = active.current;
      let saved = row;
      for (let pending = current(); pending; pending = current()) {
        pending.saver.flush();
        saved = await current()?.request;
        if (!saved) return;
      }
      if (saved) continueWith(saved, visit?.key === key && active.current === visit);
    }

    return {
      value: draft?.value,
      saving: !!draft && !draft.error,
      error: draft?.error,
      edit,
      flush: () => current()?.saver.flush(),
      afterSave,
      retry,
      discard() {
        current()?.saver.cancel();
        put(undefined);
      },
    };
  };
}
