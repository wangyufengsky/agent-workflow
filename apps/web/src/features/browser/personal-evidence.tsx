import {
  ATTACHMENTS_PER_INPUT_MAX,
  capturePersonalEvidenceOp,
  listPersonalEvidenceOp,
  type PersonalCapture,
  type PersonalEvidence,
  pickFrontendElementOp,
  searchPersonalSourcesOp,
  setPersonalAccessOp,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useState } from 'react';
import { callOperation } from '../../api/client.ts';
import { ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Drawer } from '../../components/drawer.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { ATTACHMENTS_COPY } from '../../copy/attachments.ts';
import { EVIDENCE_COPY as C } from '../../copy/browser-evidence.ts';
import { useUiStore } from '../../state/ui.store.ts';
import { conversationsQuery, useCreateConversation } from '../assistant/assistant.queries.ts';
import { titleOf } from '../assistant/conversation-menu.tsx';
import { openFile, openWorkspaceTab, useWorkbench } from '../assistant/workspace-state.ts';
import { useAttachmentDraft } from '../attachments/use-attachment-draft.ts';
import styles from './evidence.module.css';
import { personalKey } from './personal-access.tsx';

type Mode = 'open' | 'read' | 'control';

export function PersonalTools({ tabId, armed }: { tabId: string; armed: boolean }) {
  const [mode, setMode] = useState<Mode>();
  const [picking, setPicking] = useState<string>();
  const pick = useMutation({
    mutationFn: ({ requestId, cancel }: { requestId: string; cancel: boolean }) =>
      callOperation(pickFrontendElementOp, { tabId, requestId, cancel }),
    onSuccess: ({ element }) => {
      if (element) setMode('open');
    },
    onSettled: () => setPicking(undefined),
  });
  return (
    <>
      <Button
        size="sm"
        aria-pressed={Boolean(picking)}
        onClick={() => {
          const requestId = picking ?? crypto.randomUUID();
          setPicking(requestId);
          pick.mutate({ requestId, cancel: Boolean(picking) });
        }}
      >
        {picking ? C.picking : C.pick}
      </Button>
      {(['open', 'read', 'control'] as const).map((action) => (
        <Button size="sm" key={action} disabled={Boolean(picking)} onClick={() => setMode(action)}>
          {C[action]}
        </Button>
      ))}
      {armed && <span className="hint">{C.armed}</span>}
      {pick.isError && <ErrorState error={pick.error} />}
      {mode && <EvidencePanel tabId={tabId} mode={mode} close={() => setMode(undefined)} />}
    </>
  );
}

export function EvidencePanel({ tabId, mode, close }: { tabId: string; mode: Mode; close: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const home = useRouterState({ select: (s) => s.location.pathname === ROUTES.home });
  const conversations = useQuery(conversationsQuery);
  const list = conversations.data?.filter((c) => !c.archived) ?? [];
  const active = useUiStore((s) => s.activeConversationId);
  const [selected, setSelected] = useState<string>();
  const conversation = list.find((c) => c.id === (selected ?? active)) ?? list[0];
  const create = useCreateConversation();
  const page = useQuery({
    queryKey: ['personal-evidence', tabId],
    queryFn: () => callOperation(listPersonalEvidenceOp, { tabId }),
    gcTime: 0,
    staleTime: Infinity,
  });
  const show = (id: string, path?: string) => {
    close();
    useUiStore.setState({ activeConversationId: id });
    window.dispatchEvent(new Event('aw:personal-target'));
    if (home || path) {
      if (path && conversation?.workspace) openFile(id, path, undefined, conversation.workspace.id);
      else openWorkspaceTab(id, { kind: 'browser', id: tabId });
      void navigate({ to: ROUTES.home, search: { conversation: id } });
    } else useUiStore.setState({ assistantOpen: true });
  };
  const allow = useMutation({
    mutationFn: async (action: 'read' | 'control') => {
      if (!conversation || !page.data) return;
      const id = conversation.id;
      useUiStore.setState({ activeConversationId: id });
      await callOperation(setPersonalAccessOp, {
        tabId,
        change: { action, conversationId: id, documentId: page.data.documentId },
      });
      await qc.invalidateQueries({ queryKey: personalKey });
      show(id);
    },
  });
  const error = page.error ?? conversations.error ?? create.error ?? allow.error;
  return (
    <Drawer
      open
      size="lg"
      title={C[mode]}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <div className={styles.stack}>
        <div className={styles.target}>
          <select
            className="input"
            aria-label={C.target}
            value={conversation?.id ?? ''}
            onChange={(e) => setSelected(e.target.value)}
          >
            {list.map((c) => (
              <option value={c.id} key={c.id}>
                {titleOf(c)}
                {c.workspace ? ` · ${c.workspace.directory}` : ''}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            pending={create.isPending}
            onClick={() => create.mutate(undefined, { onSuccess: (c) => setSelected(c.id) })}
          >
            {C.create}
          </Button>
        </div>
        {error && <ErrorState error={error} />}
        {page.data && (
          <>
            <p className="hint">{C.caption(page.data.title, page.data.url, page.data.at)}</p>
            {mode === 'open' ? (
              <EvidenceOptions
                key={page.dataUpdatedAt}
                page={page.data}
                tabId={tabId}
                id={conversation?.id}
                workspace={conversation?.workspace?.status === 'ready'}
                show={show}
                refresh={() => void page.refetch()}
              />
            ) : (
              <>
                <p>{mode === 'read' ? C.readHint : C.controlHint}</p>
                <Button
                  variant="primary"
                  pending={allow.isPending}
                  disabled={!conversation}
                  onClick={() => allow.mutate(mode)}
                >
                  {C[mode]}
                </Button>
              </>
            )}
          </>
        )}
      </div>
    </Drawer>
  );
}

function EvidenceOptions({
  page,
  tabId,
  id,
  workspace,
  show,
  refresh,
}: {
  page: PersonalEvidence;
  tabId: string;
  id: string | undefined;
  workspace: boolean;
  show: (id: string, path?: string) => void;
  refresh: () => void;
}) {
  const [failed, setFailed] = useState(page.requests.some((r) => r.error || (r.status ?? 0) >= 400));
  const [preview, setPreview] = useState<PersonalCapture>();
  const [source, setSource] = useState<{ id: string; path: string; line: number; requestId: string }>();
  const [chosen, setChosen] = useState<string[]>(page.element ? [page.element.id] : []);
  const [text, setText] = useState('');
  const search = useMutation({
    mutationFn: ({ requestId, conversationId }: { requestId: string; conversationId: string }) =>
      callOperation(searchPersonalSourcesOp, { tabId, conversationId, requestId }),
  });
  const capture = useMutation({
    mutationFn: () =>
      callOperation(capturePersonalEvidenceOp, {
        tabId,
        documentId: page.documentId,
        ...(text === 'selection' || text === 'page' ? { text } : {}),
        screenshot: chosen.includes('screenshot'),
        ...(page.element && chosen.includes(page.element.id) && { elementId: page.element.id }),
        consoleIds: page.console.filter((c) => chosen.includes(c.id)).map((c) => c.id),
        requests: page.requests
          .filter((r) => chosen.includes(r.id))
          .map((r) => ({ id: r.id, request: chosen.includes(`req${r.id}`), response: chosen.includes(`res${r.id}`) })),
      }),
    onSuccess: setPreview,
  });
  function check(key: string, label: string) {
    return (
      <label>
        <input
          type="checkbox"
          checked={chosen.includes(key)}
          onChange={(e) =>
            setChosen(
              e.target.checked
                ? [...chosen, key]
                : chosen.filter((k) => k !== key && k !== `req${key}` && k !== `res${key}`),
            )
          }
        />
        {label}
      </label>
    );
  }
  if (preview)
    return (
      <Review
        data={preview}
        id={id}
        show={show}
        back={() => setPreview(undefined)}
        source={source && source.id === id && chosen.includes(source.requestId) ? source : undefined}
      />
    );
  const rows = page.requests.filter((r) => !failed || r.error || (r.status ?? 0) >= 400);
  return (
    <>
      <div className={styles.row}>
        <Button size="sm" onClick={refresh}>
          {C.refresh}
        </Button>
        <Button
          variant="primary"
          pending={capture.isPending}
          disabled={!text && !chosen.length}
          onClick={() => capture.mutate()}
        >
          {C.review}
        </Button>
      </div>
      {capture.isError && <ErrorState error={capture.error} />}
      <p className="hint">{C.scope}</p>
      <select className="input" aria-label={C.text} value={text} onChange={(e) => setText(e.target.value)}>
        <option value="">{C.noText}</option>
        <option value="selection">{C.selected}</option>
        <option value="page">{C.page}</option>
      </select>
      {check('screenshot', C.image)}
      {page.element ? (
        check(page.element.id, [C.element, page.element.locator, page.element.label].join(' · '))
      ) : (
        <span className="hint">{C.empty}</span>
      )}
      <strong>{C.console}</strong>
      <div className={styles.logs}>
        {page.console.map((c) => (
          <div key={c.id}>{check(c.id, `${c.level} · ${c.text}`)}</div>
        ))}
        {!page.console.length && C.noLogs}
      </div>
      <div className={styles.row}>
        <strong>{C.network}</strong>
        <label>
          <input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} />
          {C.failed}
        </label>
      </div>
      <div className={styles.logs}>
        {rows.map((r) => (
          <div key={r.id}>
            {check(r.id, C.requestLine(r))}
            {chosen.includes(r.id) && (
              <div className={styles.row}>
                {r.hasPostData && check(`req${r.id}`, C.request)}
                {r.hasResponse && check(`res${r.id}`, C.response)}
                {id && workspace ? (
                  <Button
                    size="sm"
                    pending={search.isPending}
                    onClick={() => search.mutate({ requestId: r.id, conversationId: id })}
                  >
                    {C.search}
                  </Button>
                ) : (
                  <span className="hint">{C.chooseDevelopment}</span>
                )}
              </div>
            )}
          </div>
        ))}
        {!rows.length && C.noLogs}
      </div>
      {search.isError && <ErrorState error={search.error} />}
      {id && search.variables?.conversationId === id && chosen.includes(search.variables.requestId) && search.data && (
        <div className={styles.logs}>
          {!search.data.items.length && C.noSources}
          {search.data.items.map((item) => (
            <div key={`${item.path}:${item.line}`}>
              <Button size="sm" onClick={() => show(id, item.path)}>
                {item.path}:{item.line}
              </Button>
              <pre>{item.text}</pre>
              <label>
                <input
                  type="checkbox"
                  checked={
                    source?.id === id &&
                    source.path === item.path &&
                    source.line === item.line &&
                    source.requestId === search.variables?.requestId
                  }
                  onChange={(e) =>
                    setSource(
                      e.target.checked && search.variables
                        ? { id, path: item.path, line: item.line, requestId: search.variables.requestId }
                        : undefined,
                    )
                  }
                />
                {C.attachSource}
              </label>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Review({
  data,
  id,
  show,
  back,
  source,
}: {
  source: { path: string; line: number } | undefined;
  data: PersonalCapture;
  id: string | undefined;
  show: (id: string, path?: string) => void;
  back: () => void;
}) {
  const reserved = useWorkbench(id ?? '').refs?.length ?? 0;
  const draft = useAttachmentDraft(reserved, id);
  const tooMany = draft.items.length + reserved + (data.image ? 2 : 1) > ATTACHMENTS_PER_INPUT_MAX;
  const body = source ? C.withSource(C.body(data), source) : C.body(data);
  function attach() {
    if (!id) return;
    const files = [new File([body], C.file(data.at, 'txt'), { type: 'text/plain' })];
    if (data.image)
      files.push(
        new File([Uint8Array.from(atob(data.image), (c) => c.charCodeAt(0))], C.file(data.at, 'jpg'), {
          type: 'image/jpeg',
        }),
      );
    draft.addFiles(files);
    show(id, source?.path);
  }
  return (
    <>
      <p className="hint">{C.snapshot}</p>
      <pre>{body}</pre>
      {data.image && <img src={`data:image/jpeg;base64,${data.image}`} alt={C.image} />}
      {tooMany && <p role="alert">{ATTACHMENTS_COPY.tooMany}</p>}
      <div className={styles.row}>
        <Button onClick={back}>{C.back}</Button>
        <Button variant="primary" disabled={!id || tooMany} onClick={attach}>
          {C.insert}
        </Button>
      </div>
    </>
  );
}
