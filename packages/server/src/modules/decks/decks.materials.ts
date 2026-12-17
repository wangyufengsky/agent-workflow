import {
  AppError,
  type ArtifactVersion,
  type CitationDTO,
  CitationType,
  DECK_MATERIALS_MAX_CHARS,
  type DeckMaterialInput,
  DeckMaterialKind,
  type DesignDTO,
  databaseCitationLabel,
  ErrorCode,
  type GitReviewDTO,
  type KnowledgeConversationDTO,
  KnowledgeTurnStatus,
  type TaskDetailDTO,
} from '@aw/shared';
import { renderDesignMaterial, renderGitReviewMaterial } from './decks.design-materials.ts';

/** Pasted text is listed by its first line. */
const PASTED_TITLE_MAX_CHARS = 40;
const firstLine = (text: string) => (text.trim().split('\n')[0] ?? '').slice(0, PASTED_TITLE_MAX_CHARS);

/** One material as snapshotted into a PPT (23 §7.2): Markdown the AI reads in its first message. */
export type MaterialSnapshot = {
  kind: DeckMaterialKind;
  refId: string | null;
  artifactVersionId?: string;
  title: string;
  /** The project the material belongs to, if any: a PPT has at most one. */
  projectId: string | null;
  content: string;
};

export type MaterialSources = {
  task(id: string): TaskDetailDTO;
  artifact(
    taskId: string,
    versionId: string,
    limit: number,
  ): Promise<{ version: ArtifactVersion; text: string; chars: number }>;
  knowledge(id: string): KnowledgeConversationDTO;
  design(id: string): DesignDTO;
  gitReview(id: string): GitReviewDTO;
  /** Reads the page with the website session, read only (`browser.readUrl`). */
  web(url: string): Promise<WebPage>;
};

type WebPage = { url: string; title: string; page: string; logs: { requests: readonly WebRequest[] } };
type WebRequest = { url: string; status: number | null; resourceType: string };

const withoutHash = (url: string) => url.split('#')[0];

/** The task's result for the AI: requirement, summary, assumptions and the files it changed (not the diff itself). */
function taskSnapshot(task: TaskDetailDTO): string {
  const { result } = task;
  if (result === null) {
    throw new AppError(ErrorCode.ValidationFailed, `Task ${task.key} has no result yet`, {
      issues: [{ path: ['materials'], message: `task ${task.key} has no result yet` }],
    });
  }
  const files = result.files.map((f) => `- ${f.path} (+${f.additions ?? 0} −${f.deletions ?? 0})`);
  return [
    `# Task ${task.key} · ${task.title}`,
    `Project: ${task.project.name} · Workflow: ${task.workflow.name}`,
    '## Requirement',
    task.requirement,
    '## Result summary',
    result.summary,
    '## Assumptions',
    result.assumptions.length === 0 ? 'None.' : result.assumptions.map((a) => `- ${a}`).join('\n'),
    `## Changed files (${result.filesChanged}, +${result.insertions} −${result.deletions})`,
    files.length === 0 ? 'None.' : files.join('\n'),
  ].join('\n\n');
}

/** The answered questions of a knowledge conversation, citations written out with the cited lines. */
function citationLine(c: CitationDTO, i: number): string {
  switch (c.type) {
    case CitationType.Design:
      return ['[' + (i + 1) + '] ' + c.title, c.excerpt].join('\n\n');
    case CitationType.File:
      return `[${i + 1}] ${c.path} lines ${c.startLine}–${c.endLine}\n\n\`\`\`\n${c.excerpt}\n\`\`\``;
    case CitationType.Database:
      return `[${i + 1}] database ${databaseCitationLabel(c)}: ${c.sql}`;
    case CitationType.Web:
      return c.excerpt === null
        ? `[${i + 1}] ${c.title ?? c.url} (${c.url})`
        : `[${i + 1}] ${c.title ?? c.url} (${c.url})\n\n\`\`\`\n${c.excerpt}\n\`\`\``;
  }
}

function knowledgeSnapshot(conversation: KnowledgeConversationDTO): string {
  const turns = conversation.turns.filter((t) => t.status === KnowledgeTurnStatus.Answered && t.answer !== null);
  if (turns.length === 0) {
    throw new AppError(ErrorCode.ValidationFailed, `Knowledge conversation ${conversation.id} has no answer`, {
      issues: [{ path: ['materials'], message: 'the knowledge conversation has no answered question' }],
    });
  }
  const sections = turns.map((turn) => {
    const citations = turn.citations.map(citationLine);
    return [
      `## Q: ${turn.question}`,
      turn.answer,
      ...(citations.length === 0 ? [] : ['Citations:', ...citations]),
    ].join('\n\n');
  });
  return [`# Knowledge Q&A · ${conversation.title}`, `Project: ${conversation.project.name}`, ...sections].join('\n\n');
}

/** The page's text as read once; the snapshot's own header line gives way to the title and final address. */
function webSnapshot(page: WebPage): string {
  // A read succeeds with whatever document came back, and the logs list only failed requests (status 400 or more):
  // an error page is not material, while a failed image or script of a good page does not matter.
  const document = page.logs.requests.find(
    (r) => r.resourceType === 'Document' && withoutHash(r.url) === withoutHash(page.url),
  );
  if (document !== undefined && document.status !== null) {
    throw new AppError(ErrorCode.BrowserReadFailed, `The web page answered HTTP ${document.status}`, {
      url: page.url,
      reason: `HTTP ${document.status}`,
      status: document.status,
    });
  }
  return [`# Web page · ${page.title}`, `URL: ${page.url}`, page.page.slice(page.page.indexOf('\n') + 1)].join('\n\n');
}

async function snapshotOf(input: DeckMaterialInput, sources: MaterialSources): Promise<MaterialSnapshot> {
  switch (input.kind) {
    case DeckMaterialKind.Text:
      return {
        kind: input.kind,
        refId: null,
        title: firstLine(input.content),
        projectId: null,
        content: input.content,
      };
    case DeckMaterialKind.File:
      return { kind: input.kind, refId: null, title: input.title, projectId: null, content: input.content };
    case DeckMaterialKind.Task: {
      const task = sources.task(input.taskId);
      return {
        kind: input.kind,
        refId: task.id,
        title: `${task.key} · ${task.title}`,
        projectId: task.project.id,
        content: taskSnapshot(task),
      };
    }
    case DeckMaterialKind.Artifact: {
      const task = sources.task(input.taskId);
      const { version, text, chars } = await sources.artifact(
        task.id,
        input.artifactVersionId,
        DECK_MATERIALS_MAX_CHARS,
      );
      const title = `${task.key} · ${version.name} · v${version.number}`;
      const heading = `# ${title}\n\n`;
      if (heading.length + chars > DECK_MATERIALS_MAX_CHARS) {
        const message = `${title} 超过 PPT 资料上限（${DECK_MATERIALS_MAX_CHARS} 字符）`;
        throw new AppError(ErrorCode.ValidationFailed, message, {
          issues: [{ path: ['materials'], message }],
          materialChars: heading.length + chars,
        });
      }
      return {
        kind: input.kind,
        refId: task.id,
        artifactVersionId: version.id,
        title,
        projectId: task.project.id,
        content: heading + text,
      };
    }
    case DeckMaterialKind.Knowledge: {
      const conversation = sources.knowledge(input.conversationId);
      return {
        kind: input.kind,
        refId: conversation.id,
        title: conversation.title,
        projectId: conversation.project.id,
        content: knowledgeSnapshot(conversation),
      };
    }
    case DeckMaterialKind.Design: {
      const design = sources.design(input.refId);
      return { kind: input.kind, refId: design.id, projectId: design.projectId, ...renderDesignMaterial(design) };
    }
    case DeckMaterialKind.GitReview: {
      const review = sources.gitReview(input.refId);
      return { kind: input.kind, refId: review.id, projectId: review.projectId, ...renderGitReviewMaterial(review) };
    }
    case DeckMaterialKind.Web: {
      const page = await sources.web(input.url);
      return {
        kind: input.kind,
        refId: page.url,
        title: page.title === '' ? page.url : page.title,
        projectId: null,
        content: webSnapshot(page),
      };
    }
  }
}

/**
 * Reads the material given to `decks.create` into snapshots; tasks and conversations must exist and have results, web
 * pages must be allowed by the website rules and not ask to log in. Pages are read one after another.
 */
export async function snapshotMaterials(
  inputs: readonly DeckMaterialInput[],
  sources: MaterialSources,
): Promise<MaterialSnapshot[]> {
  const snapshots: MaterialSnapshot[] = [];
  for (const input of inputs) snapshots.push(await snapshotOf(input, sources));
  return snapshots;
}

/** The materials as one block of the first message; each is fenced so the AI tells data from instructions. */
export function describeMaterials(materials: readonly { kind: DeckMaterialKind; title: string; content: string }[]) {
  if (materials.length === 0) return 'None. Work from the brief (and the project code, if there is a project).';
  return materials
    .map((m, i) => `<material index="${i + 1}" kind="${m.kind}" title="${m.title}">\n${m.content}\n</material>`)
    .join('\n\n');
}
