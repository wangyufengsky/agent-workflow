import { useEffect, useId } from 'react';
import { create, type StoreApi } from 'zustand';

/** 没有固定来源的预填表单也能把剩余输入交给新会话。离开表单即释放它自己的临时草稿。 */
function useDraftKey<T>(key: string | undefined, store: StoreApi<Record<string, T>>) {
  const id = useId();
  useEffect(() => {
    if (key === undefined)
      return () => {
        if (id in store.getState()) store.setState(({ [id]: _discarded, ...remaining }) => remaining, true);
      };
  }, [id, key, store]);
  return key ?? id;
}

/** 工作区内以来源区分尚未送出的文字，侧栏收起或从主页切回时仍可编辑。 */
type Draft = { text: string; source: string | undefined };
const useDrafts = create<Record<string, Draft | undefined>>(() => ({}));
/** 预填时读取当前存稿。用户已经输入的文字和关联附件仍归同一草稿。 */
export function prefillTextDraft(key: string, text: string, append = false, initial = '') {
  const current = useDrafts.getState()[key]?.text ?? initial;
  if (current && !append) return;
  useDrafts.setState({ [key]: { text: current ? `${current}\n${text}` : text, source: undefined } });
}

export function useTextDraft(draftId: string | undefined, initial = '', source?: string) {
  const key = useDraftKey(draftId, useDrafts);
  const saved = useDrafts((s) => s[key]);
  function change(text: string) {
    useDrafts.setState({ [key]: { text, source } });
  }
  function clear(nextKey?: string) {
    const values = useDrafts.getState();
    const current = values[key];
    if (!current) return;
    if (current === saved) useDrafts.setState({ [key]: undefined });
    else if (nextKey && !values[nextKey]) useDrafts.setState({ [key]: undefined, [nextKey]: current });
  }
  // 转交表单只恢复同一份输入产生的编辑。主输入变化后改用最新原文。
  const value = saved && saved.source === source ? saved.text : initial;
  return [value, change, clear] as const;
}

/** 首条消息受理时，余下的选择和仍在上传的附件随草稿转到新会话。 */
export function createDraftList<T>() {
  const useLists = create<Record<string, T[]>>(() => ({}));
  return function useDraftList(draftId: string | undefined) {
    const key = useDraftKey(draftId, useLists);
    const saved = useLists((s) => s[key]);
    function change(update: T[] | ((list: T[]) => T[]), owns?: (item: T) => boolean) {
      const values = useLists.getState();
      // 上传可能跨过首条消息的受理，移除后到达的结果不应重新插入。
      const owner = owns && !values[key]?.some(owns) ? Object.keys(values).find((k) => values[k]?.some(owns)) : key;
      if (owner !== undefined)
        useLists.setState({ [owner]: typeof update === 'function' ? update(values[owner] ?? []) : update });
    }
    function accepted(nextKey?: string, keep?: (item: T) => boolean) {
      const values = useLists.getState();
      const current = values[key];
      if (!current) return;
      const rest = keep ? current.filter(keep) : current === saved ? [] : current;
      if (nextKey && rest.length && !values[nextKey]?.length) useLists.setState({ [key]: [], [nextKey]: rest });
      else useLists.setState({ [key]: rest });
    }
    return [saved ?? [], change, accepted] as const;
  };
}
export const useSkillDraft = createDraftList<string>();
