import {
  type AssistantConversationDTO,
  askFromConversationOp,
  createDeckFromConversationOp,
  DECK_MATERIALS_MAX_CHARS,
  type DeckMaterialInput,
  DeckMaterialKind,
  type KnowledgeSources,
  PermissionMode,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { create } from 'zustand';
import { callOperation } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Drawer } from '../../components/drawer.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { MATERIALS_COPY as C } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { KNOWLEDGE_COPY as K } from '../../copy/knowledge.ts';
import { PPT_COPY as P } from '../../copy/ppt.ts';
import { KnowledgeThread } from '../knowledge/knowledge.page.tsx';
import {
  knowledgeConversationQuery,
  knowledgeSourceOptionsQuery,
  refreshKnowledge,
} from '../knowledge/knowledge.queries.ts';
import { ModelPicker } from '../knowledge/model-picker.tsx';
import { hasSource, SourcesPicker } from '../knowledge/sources-picker.tsx';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import { MaterialsPicker, typedChars } from '../ppt/materials-picker.tsx';
import { refreshDecks } from '../ppt/ppt.queries.ts';
import { WorkspaceDeck } from '../ppt/workspace-deck.tsx';
import { type CodeChoice, CodeSourcePicker, codeSource } from '../projects/code-source.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { CollaborationOrigin } from './collaboration-origin.tsx';
import resultStyles from './result-details.module.css';
import { knowledgePositions } from './work-position.ts';
import { currentTab, openWorkspaceTab, useWorkbench } from './workspace-state.ts';

type Material = 'knowledge' | 'deck';
type Props = {
  kind: Material;
  conversation: AssistantConversationDTO | undefined;
  projectId: string | null;
  seq: number | undefined;
  text: string;
  ensureConversation: (projectId?: string | null) => Promise<AssistantConversationDTO>;
  close: () => void;
  started: () => void;
};
type Draft = {
  sourceText: string;
  codeChoice?: CodeChoice;
  project?: string | null;
  text?: string;
  model?: string | null;
  mode?: PermissionMode;
  materials?: DeckMaterialInput[];
  selections?: Record<string, KnowledgeSources>;
};
const drafts = create<Record<string, Draft | undefined>>(() => ({}));

/** 只在提交时取得主会话，空白页取消不创建对话。来源固定在用户发起的消息。 */
export function MaterialForm({ kind, conversation, projectId, seq, text, ensureConversation, close, started }: Props) {
  const key = JSON.stringify([kind, conversation?.id ?? null, projectId, seq]);
  const saved = drafts((s) => s[key]);
  const draft = saved?.sourceText === text ? saved : { sourceText: text };
  const change = (input: Partial<Draft>) => drafts.setState({ [key]: { ...draft, ...input } });
  const projects = useQuery(projectsQuery);
  const selected = draft.project === undefined ? projectId : draft.project;
  const query = useQuery({
    ...knowledgeSourceOptionsQuery(selected ?? ''),
    enabled: kind === 'knowledge' && !!selected,
  });
  const custom = selected ? draft.selections?.[selected] : undefined;
  const sources = custom
    ? { ...custom, database: custom.database && (query.data?.databaseCount ?? 0) > 0 }
    : query.data?.defaults;
  // 在回复上发起时保留原文。多行草稿首行为主题，其余文字作为可移除的资料。
  const [first, ...rest] = text.trim().split('\n');
  const fromMessage = seq !== undefined && conversation?.title;
  const topic = fromMessage || first || conversation?.title || '';
  const excerpt = fromMessage ? text.trim() : rest.join('\n').trim();
  const materials: DeckMaterialInput[] =
    draft.materials ?? (excerpt ? [{ kind: DeckMaterialKind.Text, content: excerpt }] : []);
  const code = kind === 'deck' || sources?.code || sources?.docs ? selected : null;
  const location = codeSource(code, draft.codeChoice, conversation?.workspace);
  const chars = typedChars(materials);
  const model = useSettings()['ai.defaultModel'];
  const chosen = draft.model === undefined ? model : draft.model;
  const value = draft.text ?? (kind === 'deck' ? topic : text);
  const prompt = value.trim();
  const mode = draft.mode ?? PermissionMode.Ask;
  const qc = useQueryClient();
  const submit = useMutation({
    mutationFn: async () => {
      const owner = await ensureConversation(selected);
      const source = { id: owner.id, seq };
      if (kind === 'knowledge') {
        if (!selected || !sources) throw new Error(C.needProject);
        const item = await callOperation(askFromConversationOp, {
          source,
          question: {
            projectId: selected,
            ...location,
            question: prompt,
            model: chosen,
            permissionMode: mode,
            ...(custom ? { sources } : {}),
          },
        });
        qc.setQueryData(queryKeys.knowledgeConversation(item.id), item);
        void refreshKnowledge(qc);
        return { owner, item };
      }
      const item = await callOperation(createDeckFromConversationOp, {
        source,
        deck: { brief: prompt, model: chosen, materials, ...location, ...(selected ? { projectId: selected } : {}) },
      });
      qc.setQueryData(queryKeys.deck(item.id), item);
      void refreshDecks(qc);
      return { owner, item };
    },
    onSuccess: ({ owner, item }) => {
      drafts.setState({ [key]: undefined });
      openWorkspaceTab(owner.id, { kind, id: item.id, title: item.title });
      started();
    },
  });
  const blocked =
    kind === 'knowledge'
      ? !selected
        ? C.needProject
        : query.isError
          ? K.sourceOptionsUnavailable
          : !sources
            ? COMMON_COPY.loading
            : !hasSource(sources)
              ? K.needSource
              : null
      : chars > DECK_MATERIALS_MAX_CHARS
        ? P.tooMuch(chars, DECK_MATERIALS_MAX_CHARS)
        : null;
  return (
    <Drawer
      open
      size="lg"
      title={C[kind]}
      onOpenChange={(open) => {
        if (!open && !submit.isPending) close();
      }}
      footer={
        <>
          <Button disabled={submit.isPending} onClick={close}>
            {COMMON_COPY.cancel}
          </Button>
          <Button
            variant="primary"
            pending={submit.isPending}
            disabled={!prompt || !!blocked}
            onClick={() => submit.mutate()}
          >
            {kind === 'knowledge' ? K.send : P.generateOutline}
          </Button>
        </>
      }
    >
      <div className="col">
        {projects.isError && <ErrorState error={projects.error} />}
        <label className="field">
          <span className="label">{kind === 'knowledge' ? K.inputLabel : P.brief}</span>
          <textarea
            className="textarea"
            rows={5}
            value={value}
            placeholder={kind === 'knowledge' ? K.inputPlaceholder : P.briefPlaceholder}
            onChange={(e) => change({ text: e.target.value })}
          />
        </label>
        {kind === 'knowledge' ? (
          <>
            <label className="field">
              <span className="label">{K.project}</span>
              <select
                className="select"
                value={selected ?? ''}
                onChange={(e) => change({ project: e.target.value || null })}
              >
                <option value="">{C.chooseProject}</option>
                {projects.data?.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            {projects.data?.length === 0 && (
              <Link to={ROUTES.projects} onClick={close}>
                {C.openProjects}
              </Link>
            )}
            {selected && query.data && sources && (
              <SourcesPicker
                sources={sources}
                databaseCount={query.data.databaseCount}
                designCount={query.data.designCount}
                onChange={(next) => change({ selections: { ...draft.selections, [selected]: next } })}
              />
            )}
            {query.isError && <ErrorState error={query.error} onRetry={() => void query.refetch()} />}
          </>
        ) : (
          <>
            <p className="hint">{P.newLede}</p>
            <MaterialsPicker
              projects={projects.data ?? []}
              projectId={selected}
              materials={materials}
              onProject={(project) => change({ project })}
              onChange={(materials) => change({ materials })}
              linkedTitle={undefined}
              comparison={false}
            />
          </>
        )}
        {code && (
          <CodeSourcePicker
            projectId={code}
            workspaceId={location.workspaceId}
            current={conversation?.workspace}
            onChange={(codeChoice) => change({ codeChoice })}
          />
        )}
        <div className="row wrap">
          <ModelPicker value={chosen} projectId={selected} onChange={(model) => change({ model })} />
          {kind === 'knowledge' && (
            <PermissionPicker
              scope="knowledge"
              value={mode}
              disabled={submit.isPending}
              onChange={(mode) => change({ mode })}
            />
          )}
        </div>
        {blocked && <p className="hint">{blocked}</p>}
        {submit.isError && <ErrorState error={submit.error} />}
      </div>
    </Drawer>
  );
}

function KnowledgeDetail({ id, owner }: { id: string; owner: string }) {
  const view = useWorkbench(owner);
  const tab = currentTab(view);
  const data = useQuery(knowledgeConversationQuery(id));
  if (data.isError) return <ErrorState error={data.error} onRetry={() => void data.refetch()} />;
  if (data.isPending) return <p className="hint">{COMMON_COPY.loading}</p>;
  if (tab?.kind !== 'knowledge') return null;
  const cite = tab.citation;
  return (
    <>
      <div className={resultStyles.links}>
        <CollaborationOrigin kind="knowledge_conversation" id={id} conversationId={owner} />
        <Link
          className="btn sm"
          to={ROUTES.knowledgeConversation}
          params={{ conversationId: id }}
          search={() => (cite ? { turn: cite.turnId, cite: cite.index } : (knowledgePositions.get(id) ?? {}))}
        >
          {C.fullKnowledge}
        </Link>
      </div>
      <KnowledgeThread
        conversation={data.data}
        owner={owner}
        openTurn={cite?.turnId}
        cite={cite?.index}
        locate={(turnId, index) => {
          if (turnId) knowledgePositions.set(id, { turn: turnId, cite: index });
          else knowledgePositions.delete(id);
          openWorkspaceTab(owner, { ...tab, citation: turnId && index ? { turnId, index } : undefined });
        }}
      />
    </>
  );
}

export function MaterialDetail({
  kind,
  conversation,
  id,
}: {
  kind: Material;
  conversation: AssistantConversationDTO;
  id: string;
}) {
  return kind === 'knowledge' ? (
    <KnowledgeDetail owner={conversation.id} id={id} />
  ) : (
    <WorkspaceDeck owner={conversation.id} id={id} />
  );
}
