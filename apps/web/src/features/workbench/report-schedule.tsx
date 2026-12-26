import type { WorkbenchTemplateDTO } from '@aw/shared';
import { ErrorState } from '../../components/error-state.tsx';
import { PERSONAL_WORKBENCH_COPY as C } from '../../copy/personal-workbench.ts';
import { useSettings, type useUpdateSettings } from '../settings/settings.queries.ts';

type Props = {
  templates: WorkbenchTemplateDTO[];
  update: ReturnType<typeof useUpdateSettings>;
  writing: boolean;
};

export function ReportSchedule({ templates, update, writing }: Props) {
  const settings = useSettings();
  const dailySched = settings['workbench.scheduleDaily'];
  const weeklySched = settings['workbench.scheduleWeekly'];

  return (
    <div className="col">
      <p className="hint" style={{ marginBottom: 8 }}>
        {C.schedHint}
      </p>

      {update.isError && <ErrorState error={update.error} />}
      {(
        [
          ['daily', C.schedDailyTitle, C.schedDailyDesc(dailySched.time), dailySched],
          ['weekly', C.schedWeeklyTitle, C.schedWeeklyDesc(weeklySched.time), weeklySched],
        ] as const
      ).map(([kind, title, desc, cfg]) => {
        const key = kind === 'daily' ? 'workbench.scheduleDaily' : 'workbench.scheduleWeekly';
        // 原生时间框分段输入。改分钟不必等小时写完，但同次设置的开关与模板应等回执。
        const pending = update.isPending ? update.variables[key] : undefined;
        const editingTime = pending?.enabled === cfg.enabled && pending.templateId === cfg.templateId;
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
                aria-label={title}
                disabled={writing}
                aria-checked={cfg.enabled}
                onClick={() => update.mutate({ [key]: { ...cfg, enabled: !cfg.enabled } })}
              />
            </div>
            <div className="row wrap" style={{ opacity: cfg.enabled ? 1 : 0.6 }}>
              <input
                className="input"
                style={{ width: 120, height: 34 }}
                type="time"
                aria-label={C.scheduleTime(title)}
                disabled={writing && !editingTime}
                value={editingTime ? pending.time : cfg.time}
                onChange={(e) => {
                  if (e.target.value) update.mutate({ [key]: { ...cfg, time: e.target.value } });
                }}
              />
              <select
                className="select ellipsis"
                aria-label={C.scheduleTemplate(title)}
                disabled={writing}
                title={kindTpls.find((t) => t.id === cfg.templateId)?.name}
                style={{ width: 'auto', maxWidth: '100%', height: 34 }}
                value={cfg.templateId}
                onChange={(e) => update.mutate({ [key]: { ...cfg, templateId: e.target.value } })}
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
  );
}
