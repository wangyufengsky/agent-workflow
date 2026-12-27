import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { COMMON_COPY } from '../../copy/common.ts';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import styles from './workbench.module.css';
import { useExportMarkdown, workbenchExportPreviewQuery } from './workbench.queries.ts';
import { useWorkbenchCopy } from './workbench-copy.tsx';

type Props = {
  open: boolean;
  onOpenChange(open: boolean): void;
  onToast(msg: string): void;
};

// 选中后字重改变可能多折一行。按更新后的高度露出完整文件名，保留用户的键盘焦点。
function revealSelectedFile(button: HTMLButtonElement | null) {
  button?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export function ExportMarkdownDialog({ open, onOpenChange, onToast }: Props) {
  const preview = useQuery({ ...workbenchExportPreviewQuery, enabled: open });
  const exportMd = useExportMarkdown();
  const [selectedPath, setSelectedPath] = useState('');
  const [targetDir, setTargetDir] = useState('');
  const [overwrite, setOverwrite] = useState(false);

  const files = preview.data?.files ?? [];
  const ready = preview.isSuccess && !preview.isFetching;
  // 初次预览也记住实际路径。刷新时该文件可能已被删除，不能改选另一份。
  if (open && ready && !selectedPath && files[0]) setSelectedPath(files[0].path);
  const current = files.find((f) => f.path === selectedPath);
  const { copy, feedback } = useWorkbenchCopy(open && !preview.isError ? current?.path : undefined, current?.content);

  function downloadCurrent() {
    if (!current) return;
    const blob = new Blob([current.content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = current.path.split('/').pop() ?? 'workbench.md';
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 500);
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content className="dialog dialog-body" data-wide style={{ maxWidth: 760, paddingBottom: 20 }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
            <Dialog.Title className="section-title">{C.exportTitle}</Dialog.Title>
            <IconButton icon="x" label={C.cancel} onClick={() => onOpenChange(false)} />
          </div>
          <Dialog.Description className="hint" style={{ marginBottom: 12 }}>
            {preview.isFetching && preview.data ? <span role="status">{C.exportUpdating}</span> : C.exportDesc}
          </Dialog.Description>

          {preview.isError ? (
            <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
          ) : preview.isPending ? (
            <p className="hint">{COMMON_COPY.loading}</p>
          ) : (
            <>
              {ready && selectedPath && !current && (
                <p role="status">{preview.data.truncated ? C.exportUnlisted : C.exportMissing}</p>
              )}
              <div className={styles.exportGrid}>
                <div style={{ maxHeight: 320, overflow: 'auto' }}>
                  {files.map((f) => (
                    <button
                      key={f.path}
                      ref={current?.path === f.path ? revealSelectedFile : undefined}
                      aria-pressed={current?.path === f.path}
                      type="button"
                      className={`${styles.treeBtn} ${current?.path === f.path ? styles.treeBtnActive : ''}`}
                      onClick={() => setSelectedPath(f.path)}
                    >
                      {f.path}
                    </button>
                  ))}
                </div>
                <textarea
                  className={styles.codeBox}
                  aria-label={C.exportPreview}
                  readOnly
                  value={current?.content ?? ''}
                />
              </div>
            </>
          )}
          <div className="col" style={{ marginTop: 14, gap: 8 }}>
            <div className="row">
              <input
                className="input"
                style={{ height: 34 }}
                value={targetDir}
                onChange={(e) => setTargetDir(e.target.value)}
                placeholder={C.exportTargetPlaceholder}
              />
              <button
                type="button"
                className="btn secondary sm"
                disabled={!ready || !targetDir.trim() || exportMd.isPending}
                onClick={() =>
                  exportMd.mutate(
                    { targetDir: targetDir.trim(), overwrite },
                    {
                      onSuccess: (res) => {
                        if (res.conflicts.length > 0) onToast(C.toastExportConflict(res.conflicts.length));
                        else onToast(C.toastExported(res.written.length, res.targetDir));
                      },
                    },
                  )
                }
              >
                {C.exportToDir}
              </button>
            </div>
            {exportMd.isError &&
              exportMd.variables.targetDir === targetDir.trim() &&
              exportMd.variables.overwrite === overwrite && (
                <ErrorState error={exportMd.error} message={C.exportFailed} />
              )}
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <label className={styles.quietCheck}>
                <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
                <span>{C.exportOverwrite}</span>
              </label>
              {feedback}
              <div className="row">
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={!ready || !current}
                  onClick={() => copy('markdown')}
                >
                  {C.copyContent}
                </button>
                <button
                  type="button"
                  className="btn primary sm"
                  disabled={!ready || !current}
                  onClick={downloadCurrent}
                >
                  <Icon name="download" size="sm" />
                  {C.downloadMd}
                </button>
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
