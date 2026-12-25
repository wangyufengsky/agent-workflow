import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import styles from './workbench.module.css';
import { useExportMarkdown, workbenchExportPreviewQuery } from './workbench.queries.ts';

type Props = {
  open: boolean;
  onOpenChange(open: boolean): void;
  onToast(msg: string): void;
};

export function ExportMarkdownDialog({ open, onOpenChange, onToast }: Props) {
  const { data } = useQuery({ ...workbenchExportPreviewQuery, enabled: open });
  const exportMd = useExportMarkdown();
  const [selectedPath, setSelectedPath] = useState('');
  const [targetDir, setTargetDir] = useState('');
  const [overwrite, setOverwrite] = useState(false);

  const files = data?.files ?? [];
  const current = files.find((f) => f.path === selectedPath) ?? files[0] ?? null;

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
        <Dialog.Overlay className="modal-bg" />
        <Dialog.Content className="modal" style={{ maxWidth: 760 }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
            <Dialog.Title className="section-title">{C.exportTitle}</Dialog.Title>
            <IconButton icon="x" label={C.cancel} onClick={() => onOpenChange(false)} />
          </div>
          <p className="hint" style={{ marginBottom: 12 }}>
            {C.exportDesc}
          </p>

          <div className={styles.exportGrid}>
            <div style={{ maxHeight: 320, overflow: 'auto' }}>
              {files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className={`${styles.treeBtn} ${current?.path === f.path ? styles.treeBtnActive : ''}`}
                  onClick={() => setSelectedPath(f.path)}
                >
                  {f.path}
                </button>
              ))}
            </div>
            <pre className={styles.codeBox}>{current?.content ?? ''}</pre>
          </div>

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
                disabled={!targetDir.trim() || exportMd.isPending}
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
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <label className={styles.quietCheck}>
                <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
                <span>{C.exportOverwrite}</span>
              </label>
              <div className="row">
                <button
                  type="button"
                  className="btn ghost sm"
                  disabled={!current}
                  onClick={() => {
                    if (!current) return;
                    void navigator.clipboard?.writeText(current.content);
                    onToast(C.toastCopied);
                  }}
                >
                  {C.copyContent}
                </button>
                <button type="button" className="btn primary sm" disabled={!current} onClick={downloadCurrent}>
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
