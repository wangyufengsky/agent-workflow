import {
  type AssistantConversationDTO,
  type DevelopmentAgentDTO,
  DevelopmentRole,
  DevelopmentWorkspaceStatus,
  deleteDevelopmentAgentOp,
  listDevelopmentAgentsOp,
  listExternalMcpOp,
  type SaveDevelopmentAgent,
  saveDevelopmentAgentOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ModelEffortField } from '../../components/model-effort-field.tsx';
import { ASSISTANT_SETTINGS_COPY } from '../../copy/assistant.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY as C } from '../../copy/development.ts';
import { environmentQuery } from '../onboarding/environment.queries.ts';
import { usableModels } from '../onboarding/usable-models.ts';
import { conversationsQuery, useUpdateConversation } from './assistant.queries.ts';
import s from './development.module.css';

function AgentForm({
  draft,
  projectId,
  cancel,
  saved,
}: {
  draft: SaveDevelopmentAgent;
  projectId: string;
  cancel: () => void;
  saved: () => void;
}) {
  const [v, set] = useState(draft);
  const env = useQuery(environmentQuery);
  const models = usableModels(env.data?.models.available ?? [], v.projectId ?? null);
  const key = v.modelPreference?.model;
  const selected = models.find((m) => `${m.providerId}/${m.modelId}` === key);
  const save = useMutation({ mutationFn: () => callOperation(saveDevelopmentAgentOp, v), onSuccess: saved });
  return (
    <form
      className={s.content}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <span className="hint">{C.editHint}</span>
      <label className="field">
        {C.name}
        <input className="input" value={v.name} required onChange={(e) => set({ ...v, name: e.target.value })} />
      </label>
      <label className="field">
        {C.description}
        <input
          className="input"
          value={v.description}
          required
          onChange={(e) => set({ ...v, description: e.target.value })}
        />
      </label>
      <label className="field">
        {C.source}
        <select
          className="select"
          value={v.projectId ?? ''}
          onChange={(e) => set({ ...v, projectId: e.target.value || undefined })}
        >
          <option value="">{C.personal}</option>
          <option value={projectId}>{C.local}</option>
        </select>
      </label>
      <label className="field">
        {C.role}
        <select
          className="select"
          value={v.role}
          onChange={(e) => {
            const role = Object.values(DevelopmentRole).find((r) => r === e.target.value);
            if (role) set({ ...v, role });
          }}
        >
          {Object.values(DevelopmentRole).map((r) => (
            <option key={r} value={r}>
              {C.names[r]}
            </option>
          ))}
        </select>
      </label>
      <span className="hint">{C.about[v.role]}</span>
      <label className="field">
        {C.prompt}
        <textarea className="input" rows={4} value={v.prompt} onChange={(e) => set({ ...v, prompt: e.target.value })} />
      </label>
      <label className="field">
        {C.model}
        <select
          className="select"
          value={key ?? ''}
          onChange={(e) =>
            set({ ...v, modelPreference: e.target.value ? { model: e.target.value, variant: null } : null })
          }
        >
          <option value="">{C.defaultModel}</option>
          {key && !selected && (
            <option value={key} disabled>
              {key}
            </option>
          )}
          {models.map((m) => (
            <option key={`${m.providerId}/${m.modelId}`} value={`${m.providerId}/${m.modelId}`}>
              {m.name} · {m.providerId}
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <ModelEffortField
          model={selected}
          value={v.modelPreference}
          onChange={(pref) => set({ ...v, modelPreference: pref })}
        />
      )}
      {env.isError && <ErrorState error={env.error} onRetry={() => void env.refetch()} />}
      {save.isError && <ErrorState error={save.error} />}
      <div className={s.row}>
        <Button onClick={cancel}>{COMMON_COPY.cancel}</Button>
        <Button
          type="submit"
          variant="primary"
          pending={save.isPending}
          disabled={!v.name.trim() || !v.description.trim() || (!!key && !selected)}
        >
          {COMMON_COPY.save}
        </Button>
      </div>
    </form>
  );
}
function WorkspaceMcp({ conversation: c }: { conversation: AssistantConversationDTO }) {
  const [open, setOpen] = useState(false);
  const workspace = c.workspace;
  const servers = useQuery({
    queryKey: ['workspace', c.id, workspace?.id, 'externalMcp'],
    queryFn: async () => (await callOperation(listExternalMcpOp, { id: c.id })).items,
    enabled: open,
  });
  if (workspace?.status !== DevelopmentWorkspaceStatus.Ready || (!workspace.trusted && workspace.configSources.length))
    return null;
  return (
    <details className={s.block} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{C.mcp}</summary>
      <p className="hint">{C.mcpHint}</p>
      {servers.isPending && COMMON_COPY.loading}
      {servers.isError && <ErrorState error={servers.error} onRetry={() => void servers.refetch()} />}
      {servers.data?.length === 0 && C.noMcp}
      {servers.data?.map((server) => (
        <div key={server.name}>
          {server.name} · {ASSISTANT_SETTINGS_COPY.externalMcpStatus[server.status]} {server.error}
        </div>
      ))}
    </details>
  );
}
export function AgentDialog({
  conversation: c,
  projectId,
  close,
}: {
  conversation: AssistantConversationDTO;
  projectId: string;
  close: () => void;
}) {
  const client = useQueryClient();
  const [draft, edit] = useState<SaveDevelopmentAgent>();
  const [confirm, ask] = useState<string>();
  const queryKey = ['development', 'agents', projectId];
  const list = useQuery({ queryKey, queryFn: () => callOperation(listDevelopmentAgentsOp, { projectId }) });
  const update = useUpdateConversation();
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['development', 'agents'] }),
      client.invalidateQueries({ queryKey: conversationsQuery.queryKey }),
    ]);
    edit(undefined);
    ask(undefined);
  };
  const remove = useMutation({
    mutationFn: (id: string) => callOperation(deleteDevelopmentAgentOp, { id }),
    onSuccess: refresh,
  });
  function change(a: DevelopmentAgentDTO) {
    const { id, name, role, projectId, description, prompt, modelPreference } = a;
    edit({ id, name, role, projectId, description, prompt, modelPreference });
  }
  const add = () =>
    edit({ name: '', description: '', role: DevelopmentRole.Plan, projectId, prompt: '', modelPreference: null });
  const cancel = () => edit(undefined);
  if (draft)
    return (
      <Dialog open onOpenChange={cancel} title={draft.id ? C.agentEdit : C.add}>
        <AgentForm draft={draft} projectId={projectId} cancel={cancel} saved={refresh} />
      </Dialog>
    );
  return (
    <Dialog
      open
      onOpenChange={close}
      title={C.agents}
      footer={
        <>
          <Button onClick={close}>{COMMON_COPY.close}</Button>
          <Button variant="primary" onClick={add}>
            {C.add}
          </Button>
        </>
      }
    >
      <div className={s.content}>
        {list.isPending && COMMON_COPY.loading}
        {list.isError && <ErrorState error={list.error} onRetry={() => void list.refetch()} />}
        {c.busy && <span role="status">{C.pending}</span>}
        {list.data?.items.map((a) => {
          const active = a.id === c.agent?.id;
          return (
            <section key={a.id} className={s.block} data-selected={active || undefined}>
              <div className={s.row}>
                <strong>{C.agent(a)}</strong>
                <small>{a.builtin ? C.builtin : a.projectId ? C.local : C.personal}</small>
                <Button
                  size="sm"
                  disabled={active || c.busy || update.isPending}
                  onClick={() => update.mutate({ id: c.id, agentId: a.id }, { onSuccess: close })}
                >
                  {active ? C.current : C.chooseAgent}
                </Button>
              </div>
              {a.builtin ? C.about[a.role] : a.description}
              <small className="hint">
                {C.names[a.role]} · {a.modelPreference?.model ?? C.defaultModel} {a.modelPreference?.variant}
              </small>
              <details>
                <summary>{C.tools}</summary>
                {!a.builtin && <p>{C.about[a.role]}</p>}
                <code>{a.tools.join(', ')}</code>
              </details>
              {!a.builtin && (
                <div className={s.row}>
                  {confirm === a.id ? (
                    <>
                      <span>{C.removeHint}</span>
                      <Button size="sm" onClick={() => ask(undefined)}>
                        {COMMON_COPY.cancel}
                      </Button>
                      <Button size="sm" variant="danger" pending={remove.isPending} onClick={() => remove.mutate(a.id)}>
                        {C.removeConfirm}
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button size="sm" disabled={active && c.busy} onClick={() => change(a)}>
                        {C.edit}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={active}
                        title={C.removeHint}
                        onClick={() => ask(a.id)}
                      >
                        {C.remove}
                      </Button>
                    </>
                  )}
                </div>
              )}
              {remove.isError && remove.variables === a.id && <ErrorState error={remove.error} />}
              {update.isError && update.variables?.agentId === a.id && <ErrorState error={update.error} />}
            </section>
          );
        })}
        <WorkspaceMcp conversation={c} />
      </div>
    </Dialog>
  );
}
