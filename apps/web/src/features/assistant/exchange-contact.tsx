import {
  type AssistantConfirmationDTO,
  beginSessionContactOp,
  confirmAssistantCallOp,
  contactSessionOp,
  DevelopmentWorkspaceStatus,
  grantSessionAccessOp,
  proposeSessionContactOp,
  type SessionAccessDTO,
  StatusTone,
} from '@aw/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { create } from 'zustand';
import { callOperation } from '../../api/client.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { toast } from '../../components/toast.tsx';
import { COMMON_COPY, formatDateTime } from '../../copy/common.ts';
import { EXCHANGE_COPY as C } from '../../copy/continuity.ts';
import { gitBranchesQuery } from '../git/git.queries.ts';
import { projectsQuery } from '../projects/projects.queries.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { conversationsQuery } from './assistant.queries.ts';
import s from './continuity.module.css';
import { accessQuery, refreshContinuity, useCommandKey } from './continuity.queries.ts';
import { ExchangeExcerpts } from './exchange-excerpts.tsx';
import { ExchangeFiles } from './exchange-files.tsx';
import { RelayOptions, RelayPreview } from './exchange-relay.tsx';
import { openWorkspaceTab } from './workspace-state.ts';

type Contact = {
  proposal?: AssistantConfirmationDTO;
  id: string;
  excerpt?: string | undefined;
  project?: string | undefined;
  returnFocus?: HTMLElement | null | undefined;
};
const useContact = create<{ request: Contact | null }>(() => ({ request: null }));
export const startContact = (id: string, excerpt?: string, returnFocus?: HTMLElement | null) =>
  useContact.setState({ request: { id, excerpt, returnFocus } });
const close = () => useContact.setState({ request: null });
export function ContactHost() {
  const { request } = useContact();
  return request ? <ContactForm key={request.id} {...request} /> : null;
}

export function ContactForm({
  id,
  excerpt,
  project: initial,
  returnFocus,
  proposal,
  onClose = close,
}: Contact & { onClose?: () => void }) {
  const offline = useSettings()['network.offline'];
  const plan = proposal ? proposeSessionContactOp.input.parse(proposal.input) : undefined;
  const saved = proposal?.result?.ok === false ? plan?.approved : undefined;
  const candidate = saved ?? plan?.selection;
  const draft = saved ?? plan;
  const client = useQueryClient();
  const key = useCommandKey();
  const projects = useQuery(projectsQuery),
    chats = useQuery(conversationsQuery),
    grants = useQuery(accessQuery(id));
  const [search, find] = useState(''),
    [projectId, choose] = useState(initial ?? candidate?.projectId ?? ''),
    [targetId, select] = useState(candidate?.targetId ?? '');
  const [existing, mode] = useState(saved ? !!saved.targetId : !!plan?.target),
    [notice, notify] = useState(!!draft?.notice),
    [grantId, reuse] = useState('');
  const [title, name] = useState(draft?.title ?? ''),
    [goal, ask] = useState(draft?.goal ?? ''),
    [expected, want] = useState(draft?.expected ?? ''),
    [material, attach] = useState(excerpt ?? draft?.material ?? ''),
    [alias, label] = useState(saved?.displayName ?? '');
  const [investigate, changeMode] = useState(!!saved?.directories?.length);
  const [readDirs, read] = useState(saved?.directories ?? []);
  const [sharedDirs, share] = useState(saved?.returnDirectories ?? []);
  const [files, changeFiles] = useState(saved?.returnPaths ?? []);
  const [history, changeHistory] = useState(saved?.returnHistory ?? []);
  const [amount, changeAmount] = useState(saved?.costLimitUsd?.toString() ?? '');
  const [relays, selectRelays] = useState(saved?.relayGrantIds ?? []);
  const [pinned, pin] = useState(saved?.commit ?? '');
  const items = projects.data ?? [];
  const project = items.find((p) => p.id === projectId);
  const branches = useQuery({ ...gitBranchesQuery(projectId), enabled: !!projectId && !grantId });
  const selected = grants.data?.find((g) => g.id === grantId && g.available);
  const commit =
    selected?.commit || pinned || branches.data?.find((b) => !b.remote && b.name === project?.defaultBranch)?.commit;
  const options = (chats.data ?? []).filter(
    (c) =>
      c.id !== id &&
      c.projectId === projectId &&
      !c.delegationParentId &&
      !c.archived &&
      (!c.workspace || c.workspace.status === DevelopmentWorkspaceStatus.Ready),
  );
  const target = options.find((c) => c.id === targetId);
  const relayGrantIds = notice ? [] : (selected?.relayGrantIds ?? relays);
  const paths = selected?.returnPaths ?? files,
    seqs = selected?.returnHistory ?? history;
  const directories = selected?.directories ?? (investigate ? readDirs : []);
  const returnDirectories = selected?.returnDirectories ?? (investigate ? sharedDirs : []);
  const missingDirectory = investigate && !returnDirectories.length;
  const selectedTitle = target?.title || title.trim() || goal.trim().split('\n')[0]?.slice(0, 80) || C.untitled;
  function reset(clearExcerpt: boolean) {
    if (clearExcerpt) attach('');
    select('');
    reuse('');
    notify(false);
    pin('');
    label('');
    changeFiles([]);
    read([]);
    share([]);
    changeMode(false);
    changeHistory([]);
    selectRelays([]);
    changeAmount('');
  }
  function pick(g?: SessionAccessDTO) {
    reset(!!projectId);
    if (!g) return;
    find('');
    choose(g.projectId);
    mode(!!g.targetId);
    select(g.targetId ?? '');
    reuse(g.id);
  }
  const costLimitUsd = selected?.costLimitUsd ?? (notice || !amount.trim() ? undefined : Number(amount));
  const invalidCost =
    costLimitUsd !== undefined &&
    (!Number.isFinite(costLimitUsd) || costLimitUsd <= 0 || (!selected && !/^\d*\.?\d+$/.test(amount.trim())));
  const reviewLimit = offline && !notice && !!amount.trim();
  const valid =
    !missingDirectory &&
    !reviewLimit &&
    !invalidCost &&
    !!project &&
    !!commit &&
    (!grantId || !!selected) &&
    (!existing || !!target) &&
    material.length <= 4000;
  const action = useMutation({
    mutationFn: async (saveOnly: boolean) => {
      if (!valid || !project || !commit) throw new Error(C.selectAgain);
      const grant = {
        id,
        projectId,
        targetId: target?.id,
        commit,
        paths,
        directories,
        returnDirectories,
        history: seqs,
        returnPaths: paths,
        returnHistory: seqs,
        relayGrantIds,
        ...(costLimitUsd !== undefined && { costLimitUsd }),
        displayName: alias.trim() || undefined,
      };
      if (saveOnly) {
        await callOperation(grantSessionAccessOp, grant);
        return null;
      }
      const input = {
        id,
        goal: goal.trim(),
        notice,
        expected: expected.trim() || C.expectedDefault,
        material: material.trim() || undefined,
        title: existing ? undefined : selectedTitle,
      };
      // 只允许明确失败的提议经用户复核后再次发起。复用原调用键，防止旧卡片重复发出。
      if (saved && plan) return callOperation(beginSessionContactOp, { ...input, ...grant, clientKey: plan.clientKey });
      if (proposal) {
        const confirmed = await callOperation(confirmAssistantCallOp, {
          id: proposal.id,
          contact: { ...grant, ...input },
        });
        if (!confirmed.result?.ok) return undefined;
        return contactSessionOp.output.parse(confirmed.result.output);
      }
      if (selected)
        return callOperation(contactSessionOp, { ...input, grantId, clientKey: key.for({ input, grantId }) });
      return callOperation(beginSessionContactOp, { ...input, ...grant, clientKey: key.for({ input, grant }) });
    },
    onSuccess: async (row) => {
      key.clear();
      await refreshContinuity(client, id);
      if (row) openWorkspaceTab(id, { kind: 'exchange', id: row.id });
      else if (row === null) toast(C.allowSaved, StatusTone.Ok);
      if (proposal) {
        onClose();
        return;
      }
      if (useContact.getState().request?.id === id) close();
    },
  });
  return (
    <Dialog
      open
      scrollBody
      returnFocus={returnFocus}
      title={C.contact}
      description={C.explain}
      onOpenChange={(open) => {
        if (!open && !action.isPending) onClose();
      }}
      footer={
        <>
          <Button disabled={action.isPending} onClick={onClose}>
            {COMMON_COPY.cancel}
          </Button>
          {!selected && !proposal && (
            <Button variant="ghost" disabled={action.isPending || !valid} onClick={() => action.mutate(true)}>
              {C.allow}
            </Button>
          )}
          <Button
            variant="primary"
            pending={action.isPending}
            disabled={!valid || !goal.trim()}
            onClick={() => action.mutate(false)}
          >
            {notice ? C.notice : C.first}
          </Button>
        </>
      }
    >
      <div className={s.form}>
        {!proposal && !!grants.data?.some((g) => g.available) && (
          <label className={s.field}>
            {C.useGrant}
            <select
              className="select"
              value={grantId}
              onChange={(e) => pick(grants.data?.find((g) => g.id === e.target.value))}
            >
              <option value="">{C.newScope}</option>
              {grants.data
                .filter((g) => g.available)
                .map((g) => (
                  <option key={g.id} value={g.id}>
                    {[g.projectName, g.displayName || g.title || C.new, g.commit.slice(0, 8), g.id.slice(0, 6)].join(
                      ' · ',
                    )}
                  </option>
                ))}
            </select>
          </label>
        )}
        {!grantId && (
          <>
            <input
              className="input"
              type="search"
              value={search}
              aria-label={C.search}
              placeholder={C.search}
              onChange={(e) => find(e.target.value)}
            />
            <label className={s.field}>
              {C.project}
              <select
                className="select"
                value={projectId}
                onChange={(e) => {
                  reset(!!projectId);
                  choose(e.target.value);
                  find('');
                }}
              >
                <option value="">{C.choose}</option>
                {items
                  .filter(
                    (p) =>
                      p.id === projectId ||
                      (p.name + ' ' + p.repoPath).toLowerCase().includes(search.toLowerCase().trim()),
                  )
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {[p.name, p.repoPath.split(/[\\/]/).slice(-2).join('/'), p.id.slice(0, 6)].join(' · ')}
                    </option>
                  ))}
              </select>
            </label>
            <div className={s.wrap}>
              {[false, true].map((value) => (
                <label key={String(value)}>
                  <input
                    type="radio"
                    name="target"
                    checked={existing === value}
                    onChange={() => {
                      reset(!!targetId);
                      mode(value);
                    }}
                  />
                  {value ? C.existing : C.new}
                </label>
              ))}
              <span className={s.quiet}>{C.readOnly}</span>
            </div>
            {existing && (
              <label className={s.field}>
                {C.target}
                <select
                  className="select"
                  disabled={!project}
                  value={targetId}
                  onChange={(e) => {
                    reset(!!targetId);
                    select(e.target.value);
                  }}
                >
                  <option value="">{C.select}</option>
                  {options.map((c) => (
                    <option key={c.id} value={c.id}>
                      {[
                        c.title || C.untitled,
                        c.agent?.name || C.readOnly,
                        c.workspace?.branch,
                        c.busy ? C.processing : formatDateTime(c.updatedAt),
                        c.id.slice(0, 8),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
        {((projectId && projects.data && !project) ||
          (targetId && chats.data && !target) ||
          (grantId && !selected)) && <p role="alert">{C.selectAgain}</p>}
        {target?.busy && <p className={s.warn}>{C.queued}</p>}
        {!existing ? (
          <label className={s.field}>
            {C.name}
            <input
              className="input"
              placeholder={C.lineTitle}
              value={title}
              maxLength={120}
              onChange={(e) => name(e.target.value)}
            />
          </label>
        ) : (
          <label className={s.check}>
            <input type="checkbox" checked={notice} onChange={(e) => notify(e.target.checked)} />
            {C.onlyNotice}
          </label>
        )}
        <label className={s.field}>
          {C.question}
          <textarea className="textarea" maxLength={4000} value={goal} onChange={(e) => ask(e.target.value)} />
        </label>
        {notice ? (
          <p className={s.quiet}>{C.deliveryHint}</p>
        ) : (
          <label className={s.field}>
            {C.expected}
            <input
              className="input"
              maxLength={1200}
              placeholder={C.expectedDefault}
              value={expected}
              onChange={(e) => want(e.target.value)}
            />
          </label>
        )}
        {project && commit && !grantId && (
          <details className={s.fold}>
            <summary>
              {C.source} · {C.readCount(paths.length, seqs.length)}
            </summary>
            <div className={s.stack}>
              <label className={s.field}>
                {C.alias}
                <input
                  className="input"
                  maxLength={80}
                  placeholder={C.aliasHint}
                  value={alias}
                  onChange={(e) => label(e.target.value)}
                />
              </label>
              <div className={s.wrap}>
                {[false, true].map((value) => (
                  <label className={s.check} key={String(value)}>
                    <input
                      type="radio"
                      name="directory-mode"
                      checked={investigate === value}
                      onChange={() => changeMode(value)}
                    />
                    {value ? C.investigate : C.fixedMaterials}
                  </label>
                ))}
              </div>
              <p className={s.quiet}>
                {C.version} · {commit.slice(0, 12)}
              </p>
              {investigate && <p className={s.quiet}>{C.investigateHint}</p>}
              <strong>{C.paths}</strong>
              <p className={s.quiet}>{C.pathsHint}</p>
              <ExchangeFiles
                key={commit}
                id={projectId}
                commit={commit}
                paths={paths}
                scope={
                  investigate
                    ? {
                        read: readDirs,
                        share: sharedDirs,
                        change: (readable, shared) => {
                          pin(commit);
                          read(readable);
                          share(shared);
                        },
                      }
                    : undefined
                }
                change={(value) => {
                  pin(commit);
                  changeFiles(value);
                }}
              />
              {target && (
                <>
                  <strong>
                    {C.history} · {C.chosen(seqs.length)}
                  </strong>
                  <ExchangeExcerpts key={target.id} id={target.id} selection={seqs} onChange={changeHistory} />
                </>
              )}
            </div>
          </details>
        )}
        {reviewLimit && (
          <div className={s.note}>
            <p role="alert">{C.reviewLimit}</p>
            <Button size="sm" onClick={() => changeAmount('')}>
              {C.clearLimit}
            </Button>
          </div>
        )}
        {!offline && !grantId && !notice && (
          <details className={s.fold}>
            <summary>{C.limitTitle}</summary>
            <label className={s.field}>
              {C.limitLabel}
              <input
                className="input"
                inputMode="decimal"
                value={amount}
                aria-invalid={invalidCost}
                onChange={(e) => changeAmount(e.target.value)}
              />
            </label>
            {invalidCost && <p role="alert">{C.invalidAmount}</p>}
            <p className={s.quiet}>{C.limitHint}</p>
          </details>
        )}
        {target && !grantId && !notice && (
          <RelayOptions key={target.id} id={target.id} selected={relays} change={selectRelays} />
        )}
        <details className={s.fold} open={!!excerpt || !!draft?.material || undefined}>
          <summary>{C.material}</summary>
          <textarea
            className="textarea"
            maxLength={4000}
            value={material}
            aria-label={C.outgoing}
            onChange={(e) => attach(e.target.value)}
          />
          {material && (
            <Button size="sm" onClick={() => attach('')}>
              {C.remove}
            </Button>
          )}
        </details>
        {project && commit && (
          <div className={s.note}>
            <strong>
              {C.preview} · {C.targetText(selectedTitle)}
            </strong>
            <p>{C.origin(project.name, selected?.branch ?? project.defaultBranch, commit)}</p>
            {!!directories.length && <p>{C.readDirectories(directories)}</p>}
            {!!returnDirectories.length && <p>{C.directories(returnDirectories)}</p>}
            {missingDirectory && (
              <p role="alert" className={s.warn}>
                {C.needDirectory}
              </p>
            )}
            <p>
              {paths.length || seqs.length
                ? C.readCount(paths.length, seqs.length)
                : !material && !directories.length && C.noAttachment}
            </p>
            {paths.map((path) => (
              <p key={path}>{path}</p>
            ))}
            {seqs.map((seq) => (
              <span key={seq}>{C.messageSeq(seq)} </span>
            ))}
            {!offline && !notice && !invalidCost && costLimitUsd !== undefined && <p>{C.costLimit(costLimitUsd)}</p>}
            {target && relayGrantIds.length > 0 && <RelayPreview id={target.id} selected={relayGrantIds} />}
            {material && <div className={s.preview}>{material}</div>}
            <p>{C.allowHint}</p>
          </div>
        )}
        {[projects, chats, grants, branches].map(
          (q) => q.isError && <ErrorState key={q.error.message} error={q.error} onRetry={() => void q.refetch()} />,
        )}
        {action.isError && <ErrorState error={action.error} />}
      </div>
    </Dialog>
  );
}
