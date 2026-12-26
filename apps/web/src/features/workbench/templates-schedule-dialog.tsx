import type { WorkbenchTemplateDTO } from '@aw/shared';
import * as Dialog from '@radix-ui/react-dialog';
import { type UseQueryResult, useIsMutating } from '@tanstack/react-query';
import { useState } from 'react';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useUpdateSettings } from '../settings/settings.queries.ts';
import { useMenuDialogFocus } from './action-menu.tsx';
import { ReportSchedule } from './report-schedule.tsx';
import styles from './workbench.module.css';
import { useDeleteTemplate, useUpsertTemplate } from './workbench.queries.ts';

const scheduleScope = { id: 'workbench.schedule' };

type TemplateEdit = { name?: string; sections?: string; prompt?: string };

type Props = {
  open: boolean;
  onOpenChange(open: boolean): void;
  templateList: UseQueryResult<WorkbenchTemplateDTO[]>;
  onAskAiForTemplate(prompt: string): void;
  onToast(msg: string): void;
};

export function TemplatesScheduleDialog({ open, onOpenChange, templateList, onAskAiForTemplate, onToast }: Props) {
  const focus = useMenuDialogFocus();
  const templates = templateList.data ?? [];
  const updateSettings = useUpdateSettings(scheduleScope);
  // 回到工作台时，原页面的定时写入可能还未完成。
  const scheduling = useIsMutating({ predicate: (mutation) => mutation.options.scope?.id === scheduleScope.id }) > 0;
  const upsertTemplate = useUpsertTemplate();
  const deleteTemplate = useDeleteTemplate();
  const writing = upsertTemplate.isPending || deleteTemplate.isPending || scheduling;
  const templateError = upsertTemplate.error ?? deleteTemplate.error;

  const [tab, setTab] = useState<'templates' | 'schedule'>('templates');
  const [selectedId, setSelectedId] = useState<string>('');
  const [edits, setEdits] = useState<Record<string, TemplateEdit>>({});
  const [aiPrompt, setAiPrompt] = useState('');

  const selected = templates.find((t) => t.id === selectedId) ?? templates[0] ?? null;

  // 列表刷新只提供尚未编辑的字段。保存只清理提交时那份输入。
  const draft = selected && edits[selected.id];
  const name = draft?.name ?? selected?.name ?? '';
  const sections = draft?.sections ?? selected?.sections.join('\n') ?? '';
  const prompt = draft?.prompt ?? selected?.prompt ?? '';

  function edit(id: string, input: TemplateEdit) {
    setEdits((current) => ({ ...current, [id]: { ...current[id], ...input } }));
  }

  function clearSaved(id: string) {
    setEdits((current) => {
      if (!draft || current[id] !== draft) return current;
      const { [id]: _saved, ...others } = current;
      return others;
    });
  }

  function upsert(
    input: Parameters<typeof upsertTemplate.mutate>[0],
    onSuccess: (saved: WorkbenchTemplateDTO) => void,
  ) {
    deleteTemplate.reset();
    upsertTemplate.mutate(input, { onSuccess });
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content
          {...focus}
          className="dialog dialog-body"
          data-wide
          style={{ maxWidth: 760, paddingBottom: 20 }}
        >
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 16 }}>
            <div className="row">
              <Dialog.Title className="section-title">{C.templatesAndSchedule}</Dialog.Title>
              <button
                type="button"
                className={tab === 'templates' ? 'btn secondary sm' : 'btn ghost sm'}
                aria-pressed={tab === 'templates'}
                onClick={() => setTab('templates')}
              >
                {C.tplTab}
              </button>
              <button
                type="button"
                className={tab === 'schedule' ? 'btn secondary sm' : 'btn ghost sm'}
                aria-pressed={tab === 'schedule'}
                onClick={() => setTab('schedule')}
              >
                {C.schedTab}
              </button>
            </div>
            <IconButton icon="x" label={C.cancel} onClick={() => onOpenChange(false)} />
          </div>

          {templateList.isError && (
            <ErrorState error={templateList.error} onRetry={() => void templateList.refetch()} />
          )}
          {tab === 'templates' ? (
            <>
              <form
                className={styles.aiBox}
                onSubmit={(e) => {
                  e.preventDefault();
                  const p = aiPrompt.trim();
                  if (!p) return;
                  setAiPrompt('');
                  onOpenChange(false);
                  onAskAiForTemplate(p);
                }}
              >
                <div className="row">
                  <input
                    className="input"
                    value={aiPrompt}
                    onChange={(e) => setAiPrompt(e.target.value)}
                    placeholder={C.aiTplPlaceholder}
                  />
                  <button type="submit" className="btn primary sm" disabled={!aiPrompt.trim()}>
                    <Icon name="sparkle" size="sm" />
                    {C.aiGenerate}
                  </button>
                </div>
              </form>

              <div className={styles.tplGrid}>
                <div>
                  {templates.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`${styles.tplItem} ${selected?.id === t.id ? styles.tplItemActive : ''}`}
                      title={t.name}
                      aria-pressed={selected?.id === t.id}
                      disabled={writing}
                      onClick={() => {
                        upsertTemplate.reset();
                        deleteTemplate.reset();
                        setSelectedId(t.id);
                      }}
                    >
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <strong className="ellipsis" style={{ fontSize: 12.5 }}>
                          {t.name}
                        </strong>
                        <span className="hint">{t.kind === 'weekly' ? C.filterWeekly : C.filterDaily}</span>
                      </div>
                      <span className="hint">
                        {t.builtin ? C.builtinLabel : C.customLabel}
                        {t.isDefault ? ` · ${C.defaultLabel}` : ''}
                      </span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className="btn ghost sm"
                    disabled={writing}
                    style={{ width: '100%', justifyContent: 'flex-start', marginTop: 6 }}
                    onClick={() =>
                      upsert(
                        {
                          name: C.newTemplateName,
                          kind: 'weekly',
                          sections: [...C.newTemplateSections],
                          prompt: C.newTemplatePrompt,
                        },
                        (created) => setSelectedId(created.id),
                      )
                    }
                  >
                    <Icon name="plus" size="sm" />
                    {C.blankTemplate}
                  </button>
                </div>

                <div className="col">
                  {templateError && <ErrorState error={templateError} />}
                  {selected && (
                    <>
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <strong className="ellipsis" title={selected.name}>
                          {selected.name}
                        </strong>
                        <div className="row">
                          {!selected.isDefault && (
                            <button
                              type="button"
                              className="btn secondary sm"
                              disabled={writing}
                              onClick={() => upsert({ id: selected.id, isDefault: true }, () => onToast(C.toastSaved))}
                            >
                              {C.setDefault}
                            </button>
                          )}
                          {selected.builtin ? (
                            <button
                              type="button"
                              className="btn secondary sm"
                              disabled={writing}
                              onClick={() =>
                                upsert(
                                  {
                                    name: C.templateCopyName(selected.name),
                                    kind: selected.kind,
                                    sections: selected.sections,
                                    prompt: selected.prompt,
                                  },
                                  (created) => setSelectedId(created.id),
                                )
                              }
                            >
                              {C.duplicateTemplate}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn ghost sm"
                              style={{ color: 'var(--danger)' }}
                              disabled={writing}
                              onClick={() => {
                                upsertTemplate.reset();
                                deleteTemplate.mutate(selected.id, { onSuccess: () => clearSaved(selected.id) });
                              }}
                            >
                              {C.delete}
                            </button>
                          )}
                        </div>
                      </div>

                      <label className="field">
                        <span className="label">{C.tplName}</span>
                        <input
                          className="input"
                          disabled={selected.builtin || deleteTemplate.isPending}
                          value={name}
                          onChange={(e) => edit(selected.id, { name: e.target.value })}
                        />
                      </label>
                      <label className="field">
                        <span className="label">{C.tplSections}</span>
                        <textarea
                          className="textarea"
                          rows={4}
                          disabled={selected.builtin || deleteTemplate.isPending}
                          value={sections}
                          onChange={(e) => edit(selected.id, { sections: e.target.value })}
                        />
                      </label>
                      <label className="field">
                        <span className="label">{C.tplPrompt}</span>
                        <textarea
                          className="textarea"
                          rows={3}
                          disabled={selected.builtin || deleteTemplate.isPending}
                          value={prompt}
                          onChange={(e) => edit(selected.id, { prompt: e.target.value })}
                        />
                      </label>
                      {!selected.builtin && (
                        <div className="row" style={{ justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="btn primary sm"
                            disabled={writing || !name.trim() || !sections.trim()}
                            onClick={() => {
                              const secs = sections
                                .split('\n')
                                .map((s) => s.trim())
                                .filter(Boolean);
                              upsert({ id: selected.id, name: name.trim(), sections: secs, prompt }, () => {
                                clearSaved(selected.id);
                                onToast(C.toastSaved);
                              });
                            }}
                          >
                            {C.save}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            </>
          ) : (
            <ReportSchedule templates={templates} update={updateSettings} writing={writing} />
          )}

          <div
            className="row"
            style={{
              justifyContent: 'space-between',
              marginTop: 18,
              paddingTop: 12,
              borderTop: '1px solid var(--line)',
            }}
          >
            <output className="hint">{writing ? C.saving : C.aiTplHint}</output>
            <button type="button" className="btn primary sm" onClick={() => onOpenChange(false)}>
              {C.done}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
