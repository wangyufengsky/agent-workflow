import { useState } from 'react';
import { create } from 'zustand';

/** 工作区内以来源区分尚未送出的文字，侧栏收起或从主页切回时仍可编辑。 */
type Draft = { text: string; source: string | undefined };
const useDrafts = create<{ values: Record<string, Draft | undefined> }>(() => ({ values: {} }));
export function useTextDraft(key: string | undefined, initial = '', source?: string) {
  const [local, setLocal] = useState(initial);
  const saved = useDrafts((s) => (key === undefined ? undefined : s.values[key]));
  function change(text: string) {
    if (key === undefined) {
      setLocal(text);
      return;
    }
    useDrafts.setState(({ values }) => ({ values: { ...values, [key]: { text, source } } }));
  }
  function clear() {
    if (key !== undefined && useDrafts.getState().values[key] === saved)
      useDrafts.setState(({ values }) => ({ values: { ...values, [key]: undefined } }));
  }
  // 转交表单只恢复同一份输入产生的编辑。主输入变化后改用最新原文。
  const value = saved && saved.source === source ? saved.text : initial;
  return [key === undefined ? local : value, change, clear] as const;
}

/** 选择的附件和 Skill 与文字一样由会话持有。上传完成时按原键更新，切换到别处不丢结果。 */
export function createDraftList<T>() {
  const useLists = create<Record<string, T[]>>(() => ({}));
  return function useDraftList(key: string | undefined) {
    const [local, setLocal] = useState<T[]>([]);
    const saved = useLists((s) => (key === undefined ? undefined : s[key]));
    function change(update: T[] | ((list: T[]) => T[])) {
      if (key === undefined) setLocal(update);
      else
        useLists.setState((values) => ({ [key]: typeof update === 'function' ? update(values[key] ?? []) : update }));
    }
    return [key === undefined ? local : (saved ?? []), change] as const;
  };
}
export const useSkillDraft = createDraftList<string>();
