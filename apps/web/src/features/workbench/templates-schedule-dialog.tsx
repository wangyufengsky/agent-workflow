import type { WorkbenchTemplateDTO } from '@aw/shared';
import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useState } from 'react';
import { Icon } from '../../components/icon.tsx';
import { IconButton } from '../../components/icon-button.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useSettings, useUpdateSettings } from '../settings/settings.queries.ts';
import styles from './workbench.module.css';
import { useDeleteTemplate, useUpsertTemplate } from './workbench.queries.ts';

type Props = {
  open: boolean;
  onOpenChange(open: boolean): void;
  templates: WorkbenchTemplateDTO[];
  onAskAiForTemplate(prompt: string): void;
  onToast(msg: string): void;
};

export function TemplatesScheduleDialog({ open, onOpenChange, templates, onAskAiForTemplate, onToast }: Props) {
  const settings = useSettings();
  const updateSettings = useUpdateSettings();
  const upsertTemplate = useUpsertTemplate();
  const deleteTemplate = useDeleteTemplate();

  const [tab, setTab] = useState<'templates' | 'schedule'>('templates');
  const [selectedId, setSelectedId] = useState<string>('');
  const [name, setName] = useState('');
  const [sections, setSections] = useState('');
  const [prompt, setPrompt] = useState('');
  const [aiPrompt, setAiPrompt] = useState('');

  const selected = templates.find((t) => t.id === selectedId) ?? templates[0] ?? null;

  useEffect(() => {
    if (!selected) return;
    if (selected.id !== selectedId) setSelectedId(selected.id);
    setName(selected.name);
    setSections(selected.sections.join('\n'));
    setPrompt(selected.prompt);
  }, [selected, selectedId]);

  const dailySched = settings['workbench.scheduleDaily'];
  const weeklySched = settings['workbench.scheduleWeekly'];

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-bg" />
        <Dialog.Content className="modal" style={{ maxWidth: 760 }}>
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 16 }}>
            <div className="row">
              <Dialog.Title className="section-title">{C.templatesAndSchedule}</Dialog.Title>
              <button
                type="button"
                className={tab === 'templates' ? 'btn secondary sm' : 'btn ghost sm'}
                onClick={() => setTab('templates')}
              >
                {C.tplTab}
              </button>
              <button
                type="button"
                className={tab === 'schedule' ? 'btn secondary sm' : 'btn ghost sm'}
                onClick={() => setTab('schedule')}
              >
                {C.schedTab}
              </button>
            </div>
            <IconButton icon="x" label={C.cancel} onClick={() => onOpenChange(false)} />
          </div>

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
                      onClick={() => setSelectedId(t.id)}
                    >
                      <div className="row" style={{ justifyContent: 'space-between' }}>
                        <strong style={{ fontSize: 12.5 }}>{t.name}</strong>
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
                    style={{ width: '100%', justifyContent: 'flex-start', marginTop: 6 }}
                    onClick={() =>
                      upsertTemplate.mutate(
                        {
                          name: '新自定义模板',
                          kind: 'weekly',
                          sections: ['本周核心产出', '下周计划'],
                          prompt: '简洁清晰、去重归类。',
                        },
                        { onSuccess: (created) => setSelectedId(created.id) },
                      )
                    }
                  >
                    <Icon name="plus" size="sm" />
                    {C.blankTemplate}
                  </button>
                </div>

                {selected && (
                  <div className="col">
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <strong>{selected.name}</strong>
                      <div className="row">
                        {!selected.isDefault && (
                          <button
                            type="button"
                            className="btn secondary sm"
                            onClick={() =>
                              upsertTemplate.mutate(
                                { id: selected.id, isDefault: true },
                                { onSuccess: () => onToast(C.toastSaved) },
                              )
                            }
                          >
                            {C.setDefault}
                          </button>
                        )}
                        {selected.builtin ? (
                          <button
                            type="button"
                            className="btn secondary sm"
                            onClick={() =>
                              upsertTemplate.mutate(
                                {
                                  name: `${selected.name}（副本）`,
                                  kind: selected.kind,
                                  sections: selected.sections,
                                  prompt: selected.prompt,
                                },
                                { onSuccess: (created) => setSelectedId(created.id) },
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
                            onClick={() => {
                              deleteTemplate.mutate(selected.id);
                              setSelectedId('');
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
                        disabled={selected.builtin}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span className="label">{C.tplSections}</span>
                      <textarea
                        className="textarea"
                        rows={4}
                        disabled={selected.builtin}
                        value={sections}
                        onChange={(e) => setSections(e.target.value)}
                      />
                    </label>
                    <label className="field">
                      <span className="label">{C.tplPrompt}</span>
                      <textarea
                        className="textarea"
                        rows={3}
                        disabled={selected.builtin}
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                      />
                    </label>
                    {!selected.builtin && (
                      <div className="row" style={{ justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="btn primary sm"
                          onClick={() => {
                            const secs = sections
                              .split('\n')
                              .map((s) => s.trim())
                              .filter(Boolean);
                            if (!name.trim() || secs.length === 0) return;
                            upsertTemplate.mutate(
                              { id: selected.id, name: name.trim(), sections: secs, prompt },
                              { onSuccess: () => onToast(C.toastSaved) },
                            );
                          }}
                        >
                          {C.save}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="col">
              <p className="hint" style={{ marginBottom: 8 }}>
                {C.schedHint}
              </p>

              {(
                [
                  ['daily', C.schedDailyTitle, C.schedDailyDesc(dailySched.time), dailySched],
                  ['weekly', C.schedWeeklyTitle, C.schedWeeklyDesc(weeklySched.time), weeklySched],
                ] as const
              ).map(([kind, title, desc, cfg]) => {
                const key = kind === 'daily' ? 'workbench.scheduleDaily' : 'workbench.scheduleWeekly';
                const kindTpls = templates.filter((t) => t.kind === kind);
                return (
                  <div
                    key={kind}
                    style={{
                      padding: '14px 0',
                      borderBottom: '1px solid var(--line)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <div className="row" style={{ justifyContent: 'space-between' }}>
                      <div>
                        <strong>{title}</strong>
                        <div className="hint">{desc}</div>
                      </div>
                      <button
                        type="button"
                        className="switch"
                        role="switch"
                        aria-checked={cfg.enabled}
                        onClick={() => updateSettings.mutate({ [key]: { ...cfg, enabled: !cfg.enabled } })}
                      />
                    </div>
                    <div className="row wrap" style={{ opacity: cfg.enabled ? 1 : 0.6 }}>
                      <input
                        className="input"
                        style={{ width: 120, height: 34 }}
                        type="time"
                        value={cfg.time}
                        onChange={(e) => updateSettings.mutate({ [key]: { ...cfg, time: e.target.value } })}
                      />
                      <select
                        className="select"
                        style={{ width: 'auto', height: 34 }}
                        value={cfg.templateId}
                        onChange={(e) => updateSettings.mutate({ [key]: { ...cfg, templateId: e.target.value } })}
                      >
                        {kindTpls.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>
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
            <span className="hint">{C.aiTplHint}</span>
            <button type="button" className="btn primary sm" onClick={() => onOpenChange(false)}>
              {C.done}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
