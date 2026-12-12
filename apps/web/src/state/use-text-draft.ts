import { useState } from 'react';
import { create } from 'zustand';

/** 工作区内以来源区分尚未送出的文字，侧栏收起或从主页切回时仍可编辑。 */
const useDrafts = create<{ values: Record<string, string> }>(() => ({ values: {} }));
export function useTextDraft(key: string | undefined, initial = '') {
  const [local, setLocal] = useState(initial);
  const saved = useDrafts((s) => (key === undefined ? undefined : s.values[key]));
  function change(text: string) {
    if (key === undefined) {
      setLocal(text);
      return;
    }
    useDrafts.setState(({ values }) => ({ values: { ...values, [key]: text } }));
  }
  return [key === undefined ? local : (saved ?? initial), change] as const;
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
