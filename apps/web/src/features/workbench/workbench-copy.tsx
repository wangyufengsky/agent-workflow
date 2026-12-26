import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import styles from './workbench.module.css';

type Format = 'plain' | 'markdown';
const scope = { id: 'workbench-clipboard' };

function stripMarkdownToPlain(md: string): string {
  return md
    .replace(/^#+\s*/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 写入本次点击的可见稿。只有原文仍在时才就地显示结果，切页不打断用户。 */
export function useWorkbenchCopy(source: string | undefined, body: string | undefined) {
  const { mutate, variables, isPending, isError, data, reset } = useMutation({
    scope,
    networkMode: 'always',
    mutationFn: async ({ text, format }: { source: string; text: string; format: Format }) => {
      await navigator.clipboard.writeText(format === 'plain' ? stripMarkdownToPlain(text) : text);
      return format === 'plain' ? C.copiedPlain : C.copiedMarkdown;
    },
  });

  // 各入口按点击顺序写入。导出窗口与底下的报告可能同时挂载，只有最后一次点击能显示反馈。
  const cache = useQueryClient().getMutationCache();
  const latest = useSyncExternalStore(
    cache.subscribe,
    () => cache.getAll().findLast((m) => m.options.scope?.id === scope.id)?.state.variables,
  );
  const changed =
    variables !== undefined && (variables !== latest || variables.source !== source || variables.text !== body);
  useEffect(() => {
    if (changed) return reset();
    if (!data) return;
    const timer = window.setTimeout(reset, 2400);
    return () => window.clearTimeout(timer);
  }, [changed, data, reset]);

  const message = isPending ? C.copying : isError ? C.copyFailed : data;
  return {
    copy: (format: Format) => {
      if (source && body !== undefined) mutate({ source, text: body, format });
    },
    feedback: !changed && message && (
      <span className={styles.copyNotice} data-error={isError || undefined} role="status">
        {message}
      </span>
    ),
  };
}
