import {
  answerDraft,
  ErrorCode,
  KNOWLEDGE_MANAGER_ROLE_KEY,
  type KnowledgeConversationDTO,
  type KnowledgeSources,
  type KnowledgeTurnDTO,
  KnowledgeTurnStatus,
  PermissionMode,
} from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { COLLABORATION_COPY } from '../../copy/collaboration.ts';
import { MATERIALS_COPY } from '../../copy/collaboration-materials.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DEVELOPMENT_COPY } from '../../copy/development.ts';
import { ERROR_COPY } from '../../copy/errors.ts';
import { KNOWLEDGE_COPY as C } from '../../copy/knowledge.ts';
import { PPT_COPY } from '../../copy/ppt.ts';
import { CollaborationOrigin } from '../assistant/collaboration-origin.tsx';
import { ResultDetails } from '../assistant/result-details.tsx';
import { SourceEntry } from '../assistant/source-entry.tsx';
import { useSourceAnchor, useSourceVisit } from '../assistant/source-location.ts';
import { knowledgePositions } from '../assistant/work-position.ts';
import { useTabScroll } from '../assistant/workspace-state.ts';
import { attemptQuery, attemptTranscript, useTranscript } from '../attempts/attempt.queries.ts';
import { PermissionPicker } from '../permissions/permission-picker.tsx';
import { type CodeChoice, CodeSourcePicker, useCodeSource, WorkspaceSource } from '../projects/code-source.tsx';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { rolesQuery } from '../tasks/tasks.queries.ts';
import { Answer, DraftAnswer } from './answer.tsx';
import { Composer } from './composer.tsx';
import styles from './knowledge.module.css';
import {
  knowledgeConversationQuery,
  knowledgeSourceOptionsQuery,
  useAskKnowledge,
  useFollowUp,
  useSetKnowledgePermissionMode,
  useStopKnowledge,
} from './knowledge.queries.ts';
import { KnowledgeTaskAction } from './knowledge-task-action.tsx';
import { ModelPicker } from './model-picker.tsx';
import { ResearchCard } from './research-card.tsx';
import { SourcePanel } from './source-panel.tsx';
import { hasSource, SourcesPicker } from './sources-picker.tsx';

const welcomeRoute = getRouteApi(ROUTE_IDS.knowledge);
const conversationRoute = getRouteApi(ROUTE_IDS.knowledgeConversation);

function TopBar({
  project,
  locked,
  conversationId,
  children,
}: {
  project?: string;
  locked: boolean;
  conversationId?: string;
  children?: import('react').ReactNode;
}) {
  return (
    <div className={styles.topBar}>
      {project !== undefined && (
        <span className="chip" title={locked ? C.projectLocked : undefined}>
          <Icon name={locked ? 'lock' : 'folder'} size="sm" />
          {project}
        </span>
      )}
      <span className="grow" />
      {children}
      {conversationId !== undefined && (
        // 23 §2.5: what was found, as a PPT.
        <Link to={ROUTES.pptNew} search={{ knowledgeConversationId: conversationId }} className="btn ghost sm">
          <Icon name="slides" size="sm" />
          {PPT_COPY.makeDeck}
        </Link>
      )}
      <Link to={ROUTES.knowledgeHistory} className="btn ghost sm">
        <Icon name="clock" size="sm" />
        {C.history}
      </Link>
      {locked && (
        <Link to={ROUTES.knowledge} className="btn sm">
          <Icon name="plus" size="sm" />
          {C.newConversation}
        </Link>
      )}
    </div>
  );
}

/** First screen (18 §2.1): the project, the question box with its sources, and example questions. */
export function KnowledgeWelcomePage() {
  const { data: projects = [], isSuccess: loaded } = useQuery(projectsQuery);
  const search = welcomeRoute.useSearch();
  const navigate = useNavigate();
  const projectId =
    search.projectId === undefined ? projects[0]?.id : projects.find((p) => p.id === search.projectId)?.id;
  const missing = loaded && search.projectId !== undefined && !projectId;
  const optionsQuery = useQuery({ ...knowledgeSourceOptionsQuery(projectId ?? ''), enabled: projectId !== undefined });
  const options = optionsQuery.data;
  const [selections, setSelections] = useState<Record<string, KnowledgeSources>>({});
  const chosen = projectId === undefined ? undefined : selections[projectId];
  const sources =
    options === undefined
      ? undefined
      : chosen === undefined
        ? options.defaults
        : { ...chosen, database: chosen.database && options.databaseCount > 0 };
  const blockedReason = missing
    ? DEVELOPMENT_COPY.unavailableProject
    : optionsQuery.isError
      ? C.sourceOptionsUnavailable
      : sources === undefined
        ? COMMON_COPY.loading
        : hasSource(sources)
          ? undefined
          : C.needSource;
  const [example, setExample] = useState<string | undefined>(undefined);
  const roles = useQuery(rolesQuery).data ?? [];
  const roleModel = roles.find((r) => r.key === KNOWLEDGE_MANAGER_ROLE_KEY)?.model ?? null;
  const defaultModel = useSettings()['ai.defaultModel'];
  const [pickedModel, setPickedModel] = useState<string | null | undefined>(undefined);
  const model = pickedModel === undefined ? (roleModel ?? defaultModel) : pickedModel;
  const [choice, setChoice] = useState<CodeChoice>();
  const codeProject = sources?.code || sources?.docs ? projectId : undefined;
  const codeSource = useCodeSource(codeProject, choice);
  const ask = useAskKnowledge();
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(PermissionMode.Ask);

  return (
    <div className={styles.page}>
      <div className={styles.main}>
        <TopBar locked={false} />
        <div className={styles.welcome}>
          <span className={styles.avatar} aria-hidden="true">
            <Icon name="book" size="lg" />
          </span>
          <p className="eyebrow">
            {C.researcher} · {C.readOnly}
          </p>
          <h2 className={styles.welcomeTitle}>{C.welcomeTitle}</h2>
          <p className="lede">{C.welcomeBody}</p>
          {(projects.length > 1 || missing) && (
            <label className={styles.projectPick}>
              <span className="label">{C.project}</span>
              <select
                className="select"
                value={projectId ?? ''}
                onChange={(e) =>
                  void navigate({ to: ROUTES.knowledge, search: { projectId: e.target.value }, replace: true })
                }
              >
                {missing && (
                  <option value="" disabled>
                    {DEVELOPMENT_COPY.unavailableProject}
                  </option>
                )}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <CodeSourcePicker source={codeSource} onChange={setChoice} />
          <Composer
            key={example}
            placeholder={C.inputPlaceholder}
            initialText={example ?? ''}
            blockedReason={blockedReason ?? codeSource.problem}
            researching={false}
            pending={ask.isPending}
            tools={
              <>
                <ModelPicker value={model} projectId={projectId ?? null} onChange={setPickedModel} />
                <PermissionPicker
                  scope="knowledge"
                  value={permissionMode}
                  disabled={ask.isPending}
                  onChange={setPermissionMode}
                />
              </>
            }
            onSend={(question) => {
              if (projectId === undefined || sources === undefined) return;
              ask.mutate(
                {
                  projectId,
                  ...codeSource.location,
                  question,
                  model,
                  permissionMode,
                  ...(chosen === undefined ? {} : { sources }),
                },
                {
                  onSuccess: (c) =>
                    void navigate({ to: ROUTES.knowledgeConversation, params: { conversationId: c.id } }),
                },
              );
            }}
          >
            {projectId !== undefined && options !== undefined && sources !== undefined && (
              <SourcesPicker
                sources={sources}
                databaseCount={options.databaseCount}
                designCount={options.designCount}
                onChange={(selection) => setSelections((previous) => ({ ...previous, [projectId]: selection }))}
              />
            )}
          </Composer>
          {optionsQuery.isError && <ErrorState error={optionsQuery.error} />}
          {ask.isError && <ErrorState error={ask.error} />}
          <div className={styles.examples}>
            <span className="hint">{C.examplesTitle}</span>
            {C.examples.map((text) => (
              <button key={text} type="button" className={styles.example} onClick={() => setExample(text)}>
                <Icon name="chevRight" size="sm" />
                {text}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Turn details: its model and usage; the stream itself shows technical details in the research card (25 §5). */
function TurnDetails({ attemptId }: { attemptId: string }) {
  const attempt = useQuery(attemptQuery(attemptId)).data;
  if (attempt === undefined) return null;
  return (
    <p className="hint" data-testid="knowledge-turn-usage">
      {C.model(attempt.model)} · {C.usage(attempt.tokensInput, attempt.tokensOutput, attempt.cost)}
    </p>
  );
}

function Turn({
  turn,
  conversationId,
  projectId,
  repoPath,
  detailed,
  embedded,
  isLatest,
  activeCitation,
  onCite,
  askAgainDisabled,
  onAskAgain,
}: {
  turn: KnowledgeTurnDTO;
  conversationId: string;
  projectId: string;
  repoPath: string;
  detailed: boolean;
  embedded: boolean;
  isLatest: boolean;
  activeCitation: number | undefined;
  onCite(index: number, trigger: HTMLElement): void;
  askAgainDisabled: boolean;
  onAskAgain(): void;
}) {
  const anchor = useSourceAnchor(`knowledge-answer-${turn.id}`);
  const ended = turn.status === KnowledgeTurnStatus.Stopped || turn.status === KnowledgeTurnStatus.Failed;
  const { entries } = useTranscript(attemptTranscript(turn.attempt.id));
  // Until the checked answer replaces it, the text being written is shown as a draft (18 §5.5).
  const draft = turn.answer === null ? answerDraft(entries) : undefined;
  const compact = embedded && turn.answer !== null && !turn.awaitingInput;
  const research = (
    <>
      <p className={styles.question}>{turn.question}</p>
      <div className={styles.researcherRow}>
        <span className={styles.avatarSm} aria-hidden="true">
          <Icon name="book" size="sm" />
        </span>
        <span className="label">{C.researcher}</span>
        <span className={styles.modelTag}>{C.modelOf(turn.model)}</span>
      </div>
      <WorkspaceSource location={turn.codeLocation} />
      <ResearchCard turn={turn} entries={entries} repoPath={repoPath} detailed={detailed} />
    </>
  );
  return (
    <article
      id={`knowledge-answer-${turn.id}`}
      tabIndex={-1}
      ref={anchor}
      className={styles.turn}
      aria-label={turn.question}
      data-testid="knowledge-turn"
    >
      {!compact && research}
      {draft !== undefined && <DraftAnswer draft={draft} stopped={ended} />}
      {turn.answer !== null && (
        <>
          <Answer answer={turn.answer} citations={turn.citations} active={activeCitation} onCite={onCite} />
          <SourceEntry source={{ kind: 'knowledge', id: conversationId, turnId: turn.id, citation: activeCitation }} />
          <KnowledgeTaskAction id={conversationId} projectId={projectId} turn={turn} answer={turn.answer} />
        </>
      )}
      {ended && (
        <div className={styles.ended}>
          <span className="grow">{turn.status === KnowledgeTurnStatus.Stopped ? C.stopped : C.failed}</span>
          {isLatest && (
            <Button size="sm" icon="refresh" disabled={askAgainDisabled} onClick={onAskAgain}>
              {C.askAgain}
            </Button>
          )}
        </div>
      )}
      {turn.status === KnowledgeTurnStatus.Failed && turn.attempt.error !== null && (
        <ErrorState error={turn.attempt.error} />
      )}
      {compact ? (
        <ResultDetails label={MATERIALS_COPY.research}>
          {research}
          <TurnDetails attemptId={turn.attempt.id} />
        </ResultDetails>
      ) : (
        detailed && <TurnDetails attemptId={turn.attempt.id} />
      )}
    </article>
  );
}

export function KnowledgeThread({
  conversation,
  refreshing,
  position,
  detailed = false,
  owner,
  locate,
}: {
  conversation: KnowledgeConversationDTO;
  refreshing: boolean;
  owner?: string;
  position: { turn?: string | undefined; cite?: number | undefined } | undefined;
  detailed?: boolean;
  locate: (turn: string | undefined, cite: number | undefined) => void;
}) {
  const { turn: openTurn, cite } = position ?? {};
  const savePosition = useTabScroll(owner ?? '');
  const followUp = useFollowUp();
  const stop = useStopKnowledge();
  const changeMode = useSetKnowledgePermissionMode();
  const trigger = useRef<HTMLElement | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const requestedTop = useRef<number | undefined>(undefined);
  const bindScroll = useCallback(
    (area: HTMLDivElement | null) => {
      scroll.current = area;
      if (!owner) return;
      const release = savePosition(area);
      // 回到分屏时，恢复上次阅读位置也会触发滚动。
      requestedTop.current = area?.scrollTop;
      return release;
    },
    [owner, savePosition],
  );
  const latest = conversation.turns.at(-1);
  const researching = latest?.status === KnowledgeTurnStatus.Researching;
  const cited = conversation.turns.find((t) => t.id === openTurn);
  // A follow-up keeps the model of the question before it unless the user picks another one (D67 ④).
  const [model, setModel] = useState(latest?.model ?? null);
  // 缓存可能尚未包含目标轮次。等它出现后定位一次，普通刷新不重置阅读位置。
  const target = cited && cite === undefined ? position : undefined;
  useEffect(() => {
    if (!target?.turn) return;
    const turn = document.getElementById(`knowledge-answer-${target.turn}`);
    turn?.focus({ preventScroll: true });
    turn?.scrollIntoView({ block: 'start' });
    requestedTop.current = scroll.current?.scrollTop;
    if (owner) knowledgePositions.set(conversation.id, { turn: target.turn });
  }, [target, owner, conversation.id]);

  const readingTurn = (area = scroll.current) => {
    // 两轮都能看见时，打开引用后仍按明确指定的轮次。滚动后再按可见位置取轮次。
    if (openTurn && (cite !== undefined || (area && area.scrollTop === requestedTop.current))) return openTurn;
    if (!area || area.scrollTop + area.clientHeight >= area.scrollHeight - 1) return latest?.id;
    const top = area.getBoundingClientRect().top;
    return conversation.turns.find((t) => {
      const rect = document.getElementById(`knowledge-answer-${t.id}`)?.getBoundingClientRect();
      return rect && rect.bottom > top + 1;
    })?.id;
  };
  const missing =
    openTurn !== undefined && !cited
      ? COLLABORATION_COPY.missingTurn
      : cite !== undefined && !cited?.citations[cite - 1]
        ? COLLABORATION_COPY.missingCitation
        : null;
  const remember = (area = scroll.current) => {
    if (missing) return;
    const turn = readingTurn(area);
    if (!turn) return;
    if (owner && openTurn && cite === undefined) locate(turn, undefined);
    else knowledgePositions.set(conversation.id, { turn, cite });
  };
  const rememberOnLeave = useEffectEvent(remember);
  useLayoutEffect(
    () => () => {
      if (!owner) rememberOnLeave();
    },
    [owner],
  );

  if (missing && refreshing) return <p className="page hint">{COMMON_COPY.loading}</p>;
  if (missing)
    return (
      <div className="page">
        <p role="alert">{missing}</p>
        {!owner && <CollaborationOrigin kind="knowledge_conversation" id={conversation.id} />}
      </div>
    );
  const openCitation = (turnId: string, index: number, from?: HTMLElement) => {
    if (from !== undefined) trigger.current = from;
    locate(turnId, index);
  };
  const closeCitation = () => {
    locate(undefined, undefined);
    trigger.current?.focus();
  };
  const pending = followUp.isPending || changeMode.isPending;
  const ask = (question: string, clear?: () => void) =>
    followUp.mutate({ id: conversation.id, question, model, onAccepted: clear });

  return (
    <div className={owner ? styles.embedded : styles.page}>
      <div className={styles.main} inert={!!owner && !!cited && cite !== undefined}>
        {!owner && (
          <TopBar project={conversation.project.name} locked conversationId={conversation.id}>
            {latest && (
              <SourceEntry
                source={{ kind: 'knowledge', id: conversation.id, turnId: latest.id }}
                locate={() => ({
                  kind: 'knowledge',
                  id: conversation.id,
                  turnId: readingTurn() ?? latest.id,
                  ...(cite !== undefined ? { citation: cite } : {}),
                })}
              />
            )}
          </TopBar>
        )}
        {!owner && (
          <CollaborationOrigin
            kind="knowledge_conversation"
            id={conversation.id}
            selection={() => {
              const turnId = readingTurn();
              const seq = conversation.turns.find((t) => t.id === turnId)?.seq;
              return {
                ref: { kind: 'knowledge_conversation', id: conversation.id, turnId, cite },
                label: COLLABORATION_COPY.answer(conversation.title, seq, cite),
              };
            }}
          />
        )}
        <div
          className={styles.scroll}
          ref={bindScroll}
          onScroll={({ currentTarget }) => {
            // 定位触发的滚动不改变指定轮次。离开过该位置后，再滚回来按实际可见内容读取。
            if (currentTarget.scrollTop === requestedTop.current) return;
            requestedTop.current = undefined;
            if (owner) remember(currentTarget);
          }}
        >
          <div className={styles.axis}>
            <WorkspaceSource id={conversation.workspaceId} />
            {!latest && (
              <div className="banner danger" role="alert">
                <strong>{conversation.title}</strong>
                <span>{ERROR_COPY[ErrorCode.KnowledgeNotStarted]}</span>
              </div>
            )}
            {conversation.turns.map((turn) => (
              <Turn
                key={turn.id}
                turn={turn}
                conversationId={conversation.id}
                projectId={conversation.project.id}
                repoPath={conversation.project.repoPath}
                detailed={detailed}
                embedded={!!owner}
                isLatest={turn === latest}
                activeCitation={turn.id === openTurn ? cite : undefined}
                onCite={(index, from) => openCitation(turn.id, index, from)}
                askAgainDisabled={pending}
                onAskAgain={() => ask(turn.question)}
              />
            ))}
            {followUp.isError && <ErrorState error={followUp.error} />}
            {changeMode.isError && <ErrorState error={changeMode.error} />}
            {stop.isError && <ErrorState error={stop.error} />}
          </div>
        </div>
        <Composer
          draftId={conversation.id}
          placeholder={C.followUpPlaceholder}
          blockedReason={researching ? C.busyHint : undefined}
          researching={researching}
          pending={pending}
          onSend={ask}
          onStop={() => stop.mutate(conversation.id)}
          tools={
            <>
              <ModelPicker value={model} projectId={conversation.project.id} onChange={setModel} />
              <PermissionPicker
                scope="knowledge"
                value={conversation.permissionMode}
                disabled={pending}
                onChange={(permissionMode) => changeMode.mutate({ id: conversation.id, permissionMode })}
              />
            </>
          }
        >
          <SourcesPicker
            sources={conversation.sources}
            databaseCount={conversation.project.databaseCount}
            designCount={conversation.project.designCount}
          />
        </Composer>
      </div>
      {cited !== undefined && cite !== undefined && (
        <SourcePanel
          turnId={cited.id}
          citations={cited.citations}
          index={cite}
          onSelect={(index) => openCitation(cited.id, index)}
          onClose={closeCitation}
        />
      )}
    </div>
  );
}

/** One knowledge conversation (18 §2.1): every question with its research, answer and citations; follow-ups below. */
export function KnowledgeConversationPage() {
  const { conversationId } = conversationRoute.useParams();
  const { turn, cite, details } = conversationRoute.useSearch();
  const visit = useSourceVisit();
  // 同一问答的同一轮也可以再次打开。只有明确的定位请求才重新滚动。
  const position = useMemo(() => ({ turn, cite, visit }), [turn, cite, visit]);
  const navigate = conversationRoute.useNavigate();
  const conversation = useQuery(knowledgeConversationQuery(conversationId));
  if (conversation.isPending) return <p className="hint page">{COMMON_COPY.loading}</p>;
  if (conversation.isError) {
    return (
      <div className="page narrow">
        <ErrorState error={conversation.error} onRetry={() => void conversation.refetch()} />
      </div>
    );
  }
  // Keyed: another conversation starts with its own state (the model picker follows its latest turn).
  return (
    <KnowledgeThread
      key={conversation.data.id}
      conversation={conversation.data}
      refreshing={conversation.isFetching}
      position={position}
      detailed={details === true}
      locate={(turn, cite) => void navigate({ search: (prev) => ({ ...prev, turn, cite }), replace: true })}
    />
  );
}
