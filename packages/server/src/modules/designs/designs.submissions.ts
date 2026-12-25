import { randomUUID } from 'node:crypto';
import {
  AppError,
  type AttemptDTO,
  AttemptKind,
  AttemptStatus,
  type DbDescribeInput,
  DesignReviewState,
  DesignSectionKind,
  ErrorCode,
  type ListDesignFilesInput,
  type ReadDesignSectionInput,
  ServerEventType,
  type SubmitDesignOutlineInput,
  type SubmitDesignReviewInput,
  type SubmitDesignSectionInput,
  TRANSACTION_EXPLORER_KEY,
} from '@aw/shared';
import type { Clock } from '../../core/clock.ts';
import type { UnitOfWork } from '../../core/db/unit-of-work.ts';
import type { AttemptsService } from '../attempts/index.ts';
import type { DatabasesService } from '../databases/index.ts';
import type { BoundCheckoutDeps } from '../git/index.ts';
import { replaceSectionContent, snapshotSection } from './designs.content.ts';
import {
  commitDesignUpdateSection,
  commitDesignUpdateSnapshot,
  filesForDesignUpdateSection,
  materializeDesignUpdateFiles,
  snapshotDesignUpdateSection,
} from './designs.incremental.ts';
import { designFilePage, designScope } from './designs.planning.ts';
import { readDesignSectionPage } from './designs.prompt-section.ts';
import type { createDesignsRepo, DesignSection } from './designs.repo.ts';
import type { DesignRuns } from './designs.runs.ts';
import { isDataExplorerSectionRun } from './designs.templates.ts';
import { validateDesignOutline, validateDesignReview, validateDesignSection } from './designs.validator.ts';

type Dependencies = {
  repo: ReturnType<typeof createDesignsRepo>;
  attempts: Pick<AttemptsService, 'get' | 'markSubmitted' | 'projectOf'>;
  workspaceDirectory: BoundCheckoutDeps['workspaceDirectory'];
  databases: Pick<DatabasesService, 'linkedIds' | 'forProject' | 'investigationGrant' | 'describeByLink'>;
  unit: UnitOfWork;
  clock: Clock;
  incrementalFor: DesignRuns['incrementalFor'];
};

function invalid(path: (string | number)[], message: string): never {
  throw new AppError(ErrorCode.ValidationFailed, 'Invalid project design submission', { issues: [{ path, message }] });
}

export function createDesignSubmissions({
  repo,
  attempts,
  workspaceDirectory,
  databases,
  unit,
  clock,
  incrementalFor,
}: Dependencies) {
  function activeRun(attempt: AttemptDTO) {
    if (attempts.get(attempt.id).status !== AttemptStatus.Running)
      throw new AppError(ErrorCode.McpAttemptUnresolved, 'This project design attempt has ended');
    const run = repo.findRunByAttempt(attempt.id);
    if (run === undefined) throw new AppError(ErrorCode.McpAttemptUnresolved, 'No design run belongs to this attempt');
    const design = repo.findDesign(run.designId);
    if (design === undefined) throw new AppError(ErrorCode.DesignNotFound);
    if (design.projectId === null || design.projectId !== attempts.projectOf(attempt.id))
      throw new AppError(ErrorCode.McpToolNotAllowed, 'This design no longer belongs to the project of this attempt');
    if (repo.listRuns(design.id).at(-1)?.attemptId !== attempt.id)
      throw new AppError(ErrorCode.McpAttemptUnresolved, 'A newer project design run is registered');
    if (
      !run.isIncremental &&
      design.workspaceId !== null &&
      workspaceDirectory(design.projectId, design.workspaceId) !== attempt.directory
    )
      throw new AppError(ErrorCode.AssistantWorkspaceUnavailable, 'The design checkout changed');
    return { run, design, projectId: design.projectId };
  }

  function databaseProject(attempt: AttemptDTO): string {
    const { design, projectId } = activeRun(attempt);
    if (!isDataExplorerSectionRun(attempt.kind, design))
      throw new AppError(ErrorCode.McpToolNotAllowed, 'Only a data explorer section run may read database metadata');
    return projectId;
  }

  const noDatabase = () => new AppError(ErrorCode.McpToolNotAllowed, 'The design project has no linked database');
  const inaccessible = (connection: string) =>
    new AppError(ErrorCode.DbConnectionNotFound, 'No linked database connection', { connection });

  function databaseGrant(projectId: string, connection: string) {
    const grant = databases.investigationGrant(projectId, connection);
    if (grant !== undefined) return grant;
    if (databases.linkedIds(projectId).length === 0) throw noDatabase();
    throw inaccessible(connection);
  }

  function publish(designId: string, now: number): void {
    repo.updateDesign(designId, { updatedAt: now });
    unit.publish({ type: ServerEventType.DesignUpdated, data: { designId } });
  }

  function mustFindSection(designId: string, sectionId: string): DesignSection {
    const section = repo.listSections(designId).find(({ id }) => id === sectionId);
    if (section === undefined) throw new AppError(ErrorCode.DesignSectionNotFound);
    return section;
  }

  function context(attempt: AttemptDTO, sectionId?: string) {
    const { design, run } = activeRun(attempt);
    const files = repo.listFiles(design.id);
    const section =
      sectionId !== undefined && run.targetSectionIds.includes(sectionId)
        ? mustFindSection(design.id, sectionId)
        : undefined;
    const frozen = incrementalFor(attempt.id)?.frozen;
    const inScope = section === undefined ? undefined : designScope([section]);
    const authorized =
      frozen !== undefined && section !== undefined
        ? filesForDesignUpdateSection(section, frozen, files)
        : files.filter(({ relPath }) => inScope === undefined || inScope(relPath));
    return {
      root: attempt.directory,
      files: authorized,
      targetSectionIds: run.targetSectionIds,
    };
  }

  return {
    dbConnections(attempt: AttemptDTO) {
      const connections = databases.forProject(databaseProject(attempt));
      if (connections.length === 0) throw noDatabase();
      return { connections: connections.map(({ name, type, database }) => ({ name, type, database })) };
    },
    async dbDescribe(attempt: AttemptDTO, { connection, ...input }: DbDescribeInput) {
      const projectId = databaseProject(attempt);
      const grant = databaseGrant(projectId, connection);
      const result = await databases.describeByLink(projectId, grant.id, input);
      // 读取期间可能解绑、替换连接，也可能结束设计会话。结果须再次通过原范围检查才可返回。
      if (databaseGrant(databaseProject(attempt), connection).fingerprint !== grant.fingerprint)
        throw inaccessible(connection);
      return result;
    },
    sectionTarget(attempt: AttemptDTO, submittedTransactionSectionId?: string) {
      const { design, run } = activeRun(attempt);
      // 多章旧会话不能替模型选章。主责章按本轮模板与实际大纲确定，不猜测标题。
      const sectionId = run.targetSectionIds.length === 1 ? run.targetSectionIds[0] : undefined;
      if (design.templateSnapshot.key !== TRANSACTION_EXPLORER_KEY) return { sectionId, transaction: false };
      const selected = repo.listSections(design.id).filter((section) => section.selected);
      // 用户自定章和 AI 大纲也可以承载交易。只认本章已保存或本次尝试提交的档案。
      const target = selected.find((section) => section.id === sectionId);
      const transaction =
        selected.length === 1 ||
        selected.some(
          (section) => section.kind === DesignSectionKind.Flow && run.targetSectionIds.includes(section.id),
        ) ||
        (target !== undefined &&
          (target.id === submittedTransactionSectionId ||
            target.blocks?.some((block) => block.type === 'transaction') === true));
      return { sectionId, transaction };
    },
    readSection(attempt: AttemptDTO, input: ReadDesignSectionInput) {
      const { design, run } = activeRun(attempt);
      if (attempt.kind !== AttemptKind.DesignOutline && !run.targetSectionIds.includes(input.sectionId))
        throw new AppError(ErrorCode.McpToolNotAllowed, 'Section outside this design run');
      return readDesignSectionPage(repo, mustFindSection(design.id, input.sectionId), input);
    },
    listFiles(attempt: AttemptDTO, { query = '', offset = 0 }: ListDesignFilesInput) {
      const { design, run } = activeRun(attempt);
      const targets = repo.listSections(design.id).filter(({ id }) => run.targetSectionIds.includes(id));
      const inScope = designScope(targets);
      const inventory = repo.fileInventory(design.id);
      const frozen = incrementalFor(attempt.id)?.frozen;
      const [target] = targets;
      const files =
        frozen !== undefined && target !== undefined
          ? filesForDesignUpdateSection(target, frozen, inventory).map(({ relPath, sectionId }) => ({
              relPath,
              sectionId,
            }))
          : inventory.filter(({ relPath }) => attempt.kind === AttemptKind.DesignOutline || inScope(relPath));
      return designFilePage(files, query, offset);
    },
    submitOutline(attempt: AttemptDTO, input: SubmitDesignOutlineInput) {
      const { design } = activeRun(attempt);
      if (design.outlineConfirmedAt !== null)
        throw new AppError(ErrorCode.StateTransitionInvalid, 'The project design outline has already been confirmed');
      validateDesignOutline(input.sections, repo.listFiles(design.id));
      const now = clock.now();

      unit.transact(() => {
        repo.deleteSections(design.id);
        repo.insertSections(
          input.sections.map((section, index) => ({
            ...section,
            id: randomUUID(),
            designId: design.id,
            seq: index + 1,
            selected: true,
            summary: '',
            blocks: null,
            reviewState: DesignReviewState.None,
            reviewNotes: null,
            previous: null,
            updatedAt: now,
          })),
        );
        if (input.title !== undefined) repo.updateDesign(design.id, { title: input.title });
        attempts.markSubmitted(attempt.id);
        publish(design.id, now);
      });
      return { accepted: true } as const;
    },

    async submitSection(attempt: AttemptDTO, input: SubmitDesignSectionInput) {
      await validateDesignSection(input, context(attempt, input.sectionId));
      const { run, design } = activeRun(attempt);
      if (!run.targetSectionIds.includes(input.sectionId))
        invalid(['sectionId'], 'Choose a section targeted by this run');
      const section = mustFindSection(design.id, input.sectionId);
      if (run.doneSectionIds.includes(section.id)) invalid(['sectionId'], 'This section has already been submitted');

      const now = clock.now();
      const incremental = incrementalFor(attempt.id);
      const frozen = incremental?.frozen;
      const files = repo.listFiles(design.id);
      const oldDiagrams = repo.listDiagrams(design.id).filter(({ sectionId }) => sectionId === section.id);
      const oldDiagramIds = new Set(oldDiagrams.map(({ id }) => id));
      const diagramIds = new Map(input.diagrams.map(({ id }) => [id, oldDiagramIds.has(id) ? id : randomUUID()]));
      const diagramId = (id: string) => {
        const assigned = diagramIds.get(id);
        if (assigned === undefined) throw new Error('Validated diagram has no storage identifier');
        return assigned;
      };
      const done = [...run.doneSectionIds, section.id];
      const remainingSectionIds = run.targetSectionIds.filter((id) => !done.includes(id));

      unit.transact(() => {
        const content = {
          summary: input.summary,
          files: input.files,
          blocks: input.blocks.map((block) =>
            block.type === 'diagram_ref' || block.type === 'transaction'
              ? { ...block, diagramId: diagramId(block.diagramId) }
              : block,
          ),
          diagrams: input.diagrams.map((diagram) => ({ ...diagram, id: diagramId(diagram.id) })),
        };
        let previous =
          attempt.kind === AttemptKind.DesignRevise ? snapshotSection(section, files, oldDiagrams) : section.previous;
        if (frozen !== undefined) {
          if (previous !== null) previous = { ...previous, sourceHashes: snapshotDesignUpdateSection(section, frozen) };
          materializeDesignUpdateFiles(repo, design.id, section.id, frozen);
        }
        replaceSectionContent(
          repo,
          section,
          frozen === undefined ? files : repo.listFiles(design.id),
          content,
          previous,
          now,
        );
        if (frozen !== undefined) commitDesignUpdateSection(repo, design.id, section.id, frozen);
        repo.updateRunDone(run.id, done);
        if (remainingSectionIds.length === 0) {
          if (incremental?.advancesSnapshot) commitDesignUpdateSnapshot(repo, design.id, incremental.frozen);
          attempts.markSubmitted(attempt.id);
        }
        publish(design.id, now);
      });
      return { remainingSectionIds };
    },

    async submitReview(attempt: AttemptDTO, input: SubmitDesignReviewInput) {
      await validateDesignReview(input, context(attempt));
      const { run, design } = activeRun(attempt);
      const now = clock.now();
      const sections = new Map(repo.listSections(design.id).map((section) => [section.id, section]));
      const findings = new Map(input.findings.map((item) => [item.sectionId, item]));
      input.findings.forEach((item, index) => {
        if (!run.targetSectionIds.includes(item.sectionId))
          invalid(['findings', index, 'sectionId'], 'Choose a section targeted by this run');
      });
      const updates = run.targetSectionIds.map((sectionId) => {
        const section = sections.get(sectionId);
        if (section === undefined) throw new AppError(ErrorCode.DesignSectionNotFound);
        const finding = findings.get(sectionId);
        return {
          ...section,
          reviewState: finding?.reviewState ?? DesignReviewState.None,
          reviewNotes: finding?.notes ?? null,
          updatedAt: now,
        };
      });

      unit.transact(() => {
        for (const section of updates) repo.updateSection(section);
        repo.updateRunDone(run.id, [...findings.keys()]);
        attempts.markSubmitted(attempt.id);
        publish(design.id, now);
      });
      return { accepted: true } as const;
    },
  };
}

export type DesignSubmissions = ReturnType<typeof createDesignSubmissions>;
