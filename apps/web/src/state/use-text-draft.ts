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
