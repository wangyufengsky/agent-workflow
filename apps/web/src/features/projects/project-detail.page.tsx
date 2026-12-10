import { type ProjectDetailDTO, UiMode, type UpdateProjectRequest } from '@aw/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { ROUTE_IDS, ROUTES } from '../../app/routes.ts';
import { Button } from '../../components/button.tsx';
import { Dialog } from '../../components/dialog.tsx';
import { ErrorState } from '../../components/error-state.tsx';
import { Icon } from '../../components/icon.tsx';
import { Panel } from '../../components/panel.tsx';
import { toast } from '../../components/toast.tsx';
import { PREVIEW_COPY } from '../../copy/browser.ts';
import { COMMON_COPY } from '../../copy/common.ts';
import { DATABASES_COPY } from '../../copy/databases.ts';
import { DESIGNS_COPY } from '../../copy/designs.ts';
import { PPT_COPY } from '../../copy/ppt.ts';
import { AGENTS_MD_COPY, PROJECTS_COPY as C, PROJECT_RUNTIME_COPY } from '../../copy/projects.ts';
import { ProjectBrowserCases } from '../browser-cases/project-browser-cases.tsx';
import { ProjectDatabases } from '../databases/project-databases.tsx';
import { DEFAULT_START_WORKFLOW } from '../home/workflow-icon.ts';
import { useSettings } from '../settings/settings.queries.ts';
import { ProjectSkillBindings } from '../skills/project-skill-bindings.tsx';
import { HostingPanel } from './hosting-form.tsx';
import { ProjectModulesPanel } from './modules/project-modules.tsx';
import { ProjectAgentsMd } from './project-agents-md.tsx';
import { ProjectAllowedBash } from './project-allowed-bash.tsx';
import { ProjectPreviewForm } from './project-preview.tsx';
import { ProjectRecentTasks } from './project-recent-tasks.tsx';
import { ProjectRuntimeCheckPanel } from './project-runtime-check.tsx';
import { projectQuery, useDeleteProject, useUpdateProject } from './projects.queries.ts';

const route = getRouteApi(ROUTE_IDS.project);

function ProjectForm({ project }: { project: ProjectDetailDTO }) {
  const [name, setName] = useState(project.name);
  const [defaultBranch, setDefaultBranch] = useState(project.defaultBranch);
  const [acceptanceMode, setAcceptanceMode] = useState(project.acceptanceMode);
  const [checkCommand, setCheckCommand] = useState(project.checkCommand ?? '');
  const [perfCommand, setPerfCommand] = useState(project.perfCommand ?? '');
  const [replayCommand, setReplayCommand] = useState(project.replayCommand ?? '');
  const update = useUpdateProject(project.id);

  // Saving remounts this form (keyed by the project's update time): per-call callbacks of a mutation whose
  // component unmounted never run, so the toast follows the promise. A failure shows through the mutation's state.
  const save = (changes: Omit<UpdateProjectRequest, 'id'>) =>
    update.mutateAsync(changes).then(
      () => toast(C.saved),
      () => undefined,
    );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const command = checkCommand.trim() || null;
    const performanceCommand = perfCommand.trim() || null;
    const replay = replayCommand.trim() || null;
    // 只保存用户编辑的字段，避免把助手刚调整的其他设置改回旧值。
    void save({
      ...(name.trim() !== project.name ? { name: name.trim() } : {}),
      ...(defaultBranch.trim() !== project.defaultBranch ? { defaultBranch: defaultBranch.trim() } : {}),
      ...(acceptanceMode !== project.acceptanceMode ? { acceptanceMode } : {}),
      ...(command !== project.checkCommand ? { checkCommand: command } : {}),
      ...(performanceCommand !== project.perfCommand ? { perfCommand: performanceCommand } : {}),
      ...(replay !== project.replayCommand ? { replayCommand: replay } : {}),
    });
  };
  // Tasks start from the default branch, which is origin's when there is one: not where the user works (D216).
  const current = project.currentBranch;
  const elsewhere = current !== null && current !== project.defaultBranch;

  return (
    <form onSubmit={submit}>
      <div className="field">
        <label className="label" htmlFor="project-name">
          {C.name}
        </label>
        <input id="project-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label className="label" htmlFor="project-branch">
          {C.defaultBranch}
        </label>
        <input
          id="project-branch"
          className="input mono"
          value={defaultBranch}
          aria-describedby="project-branch-hint"
          onChange={(e) => setDefaultBranch(e.target.value)}
        />
        <p id="project-branch-hint" className="hint">
          {C.defaultBranchHint}
        </p>
        {elsewhere && (
          <div className="row" data-testid="other-branch">
            <p className="hint grow">{C.otherBranchCheckedOut(current, project.defaultBranch)}</p>
            <Button size="sm" pending={update.isPending} onClick={() => void save({ defaultBranch: current })}>
              {C.switchToBranch(current)}
            </Button>
          </div>
        )}
      </div>
      <div className="field">
        <label className="label" htmlFor="project-acceptance-mode">
          {C.acceptanceMode}
        </label>
        <select
          id="project-acceptance-mode"
          className="input"
          value={acceptanceMode}
          aria-describedby="project-acceptance-hint"
          onChange={(event) => setAcceptanceMode(event.target.value === 'command' ? 'command' : 'auto')}
        >
          <option value="auto">{C.acceptanceModes.auto}</option>
          <option value="command">{C.acceptanceModes.command}</option>
        </select>
        <p id="project-acceptance-hint" className="hint">
          {C.acceptanceModeHint}
        </p>
      </div>
      <div className="field">
        <label className="label" htmlFor="project-check">
          {C.checkCommand}
        </label>
        <input
          id="project-check"
          className="input mono"
          value={checkCommand}
          aria-describedby="project-check-hint"
          onChange={(e) => setCheckCommand(e.target.value)}
        />
        <p id="project-check-hint" className="hint">
          {acceptanceMode === 'auto' ? C.fallbackCommandHint : C.checkCommandHint}
        </p>
      </div>
      <div className="field">
        <label className="label" htmlFor="project-perf">
          {C.perfCommand}
        </label>
        <input
          id="project-perf"
          className="input mono"
          value={perfCommand}
          aria-describedby="project-perf-hint"
          onChange={(e) => setPerfCommand(e.target.value)}
        />
        <p id="project-perf-hint" className="hint">
          {C.perfCommandHint}
        </p>
      </div>
      <div className="field">
        <label className="label" htmlFor="project-replay">
          {C.replayCommand}
        </label>
        <input
          id="project-replay"
          className="input mono"
          value={replayCommand}
          aria-describedby="project-replay-hint"
          onChange={(e) => setReplayCommand(e.target.value)}
        />
        <p id="project-replay-hint" className="hint">
          {C.replayCommandHint}
        </p>
      </div>
      {update.isError && <ErrorState error={update.error} />}
      <div className="divider" />
      <Button type="submit" variant="primary" pending={update.isPending} disabled={name.trim() === ''}>
        {C.save}
      </Button>
    </form>
  );
}

export function ProjectDetailPage() {
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  const remove = useDeleteProject();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const pro = useSettings()['ui.mode'] === UiMode.Pro;

  if (project.isPending) return <p className="page hint">{COMMON_COPY.loading}</p>;
  if (project.isError) {
    return (
      <div className="page">
        <ErrorState error={project.error} onRetry={() => void project.refetch()} />
      </div>
    );
  }
  const p = project.data;
  return (
    <div className="page">
      <div className="crumbs">
        <Link to={ROUTES.projects}>{C.back}</Link>
        <span className="sep">/</span>
        <span className="cur">{p.name}</span>
      </div>
      <div className="page-head">
        <div className="grow">
          <h1 className="title">{p.name}</h1>
          <p className="lede mono">{p.repoPath}</p>
        </div>
        <div className="row wrap">
          <Link to={ROUTES.home} search={{ projectId: p.id, workflow: DEFAULT_START_WORKFLOW }} className="btn primary">
            {C.startTask}
          </Link>
          <Link to={ROUTES.home} search={{ assistantProjectId: p.id }} className="btn secondary">
            {C.askProject}
          </Link>
          <Link to={ROUTES.designs} search={{ projectId: p.id }} className="btn secondary">
            <Icon name="book" />
            {DESIGNS_COPY.openDesigns}
          </Link>
          <Link to={ROUTES.designNew} search={{ projectId: p.id }} className="btn secondary">
            <Icon name="plus" />
            {DESIGNS_COPY.newDesign}
          </Link>
        </div>
      </div>
      <section className="section">
        <ProjectModulesPanel key={p.id} projectId={p.id} branch={p.defaultBranch} />
      </section>
      <section className="section">
        <ProjectRecentTasks projectId={p.id} />
      </section>
      <section className="section">
        <ProjectBrowserCases key={p.id} projectId={p.id} />
      </section>
      <section className="section">
        <Link to={ROUTES.pptNew} search={{ projectId: p.id }} className="btn sm">
          <Icon name="slides" size="sm" />
          {PPT_COPY.makeDeck}
        </Link>
      </section>
      <section className="section">
        <Panel title={PROJECT_RUNTIME_COPY.title}>
          <ProjectRuntimeCheckPanel key={`${p.id}:${p.updatedAt}`} project={p} />
        </Panel>
      </section>
      <Panel title={C.title}>
        {/* Keyed by the saved values so the form resets when the project changes underneath it. */}
        <ProjectForm key={`${p.id}:${p.updatedAt}`} project={p} />
      </Panel>
      <section className="section">
        <Panel title={AGENTS_MD_COPY.section}>
          <ProjectAgentsMd projectId={p.id} />
        </Panel>
      </section>
      <section className="section">
        <ProjectSkillBindings projectId={p.id} />
      </section>
      <section className="section" id="project-preview">
        <Panel title={PREVIEW_COPY.section}>
          <ProjectPreviewForm key={`${p.id}:${p.updatedAt}`} project={p} />
        </Panel>
      </section>
      <section className="section">
        <Panel title={C.remote}>
          <HostingPanel key={`${p.id}:${p.updatedAt}`} project={p} />
        </Panel>
      </section>
      {pro && (
        <section className="section">
          <Panel title={DATABASES_COPY.projectSection}>
            <ProjectDatabases key={`${p.id}:${p.dbConnectionIds.join(',')}`} project={p} />
          </Panel>
        </section>
      )}
      {pro && (
        <section className="section">
          <Panel title={C.allowedBash}>
            <ProjectAllowedBash project={p} />
          </Panel>
        </section>
      )}
      <section className="section">
        <Button variant="danger" icon="trash" onClick={() => setConfirming(true)}>
          {C.delete}
        </Button>
      </section>
      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title={C.deleteTitle}
        description={C.deleteBody}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {COMMON_COPY.cancel}
            </Button>
            <Button
              variant="danger"
              pending={remove.isPending}
              onClick={() =>
                remove.mutate(p.id, {
                  onSuccess: () => {
                    toast(C.deleted);
                    void navigate({ to: ROUTES.projects, search: {} });
                  },
                })
              }
            >
              {C.delete}
            </Button>
          </>
        }
      />
    </div>
  );
}
