import {
  AppError,
  type AttemptDTO,
  AttemptKind,
  ComparisonSide,
  DESIGN_ATTEMPT_KINDS,
  ErrorCode,
  isDesignAttemptKind,
  listDesignFilesInputSchema,
  listDesignFilesOutputSchema,
  McpToolName,
  READ_PROJECT_DESIGN_SECTION_DESCRIPTION,
  readSessionDesignSectionInputSchema,
  readSessionDesignSectionOutputSchema,
  SEARCH_DESIGNS_DESCRIPTION,
  searchDesignsOutputSchema,
  searchTaskDesignsInputSchema,
  submitDesignOutlineInputSchema,
  submitDesignOutlineOutputSchema,
  submitDesignReviewInputSchema,
  submitDesignReviewOutputSchema,
  submitDesignSectionInputSchema,
  submitDesignSectionOutputSchema,
} from '@aw/shared';
import { DESIGN_PAGE_BOUNDARIES, type DesignSubmissions, type DesignsService } from '../../designs/index.ts';
import type { KnowledgeService } from '../../knowledge/index.ts';
import type { TasksService } from '../../tasks/index.ts';
import { defineMcpTool } from '../mcp.registry.ts';

const PROJECT_KINDS = [AttemptKind.Execute, AttemptKind.Review, AttemptKind.Research];

export function createDesignSubmissionTools(
  designs: DesignSubmissions,
  queries: Pick<DesignsService, 'search' | 'readProjectSection'>,
  tasks: TasksService,
  knowledge: KnowledgeService,
) {
  function projectOf(attempt: AttemptDTO) {
    if (attempt.kind === AttemptKind.Research) return knowledge.designProject(attempt);
    if (attempt.taskId === null || attempt.nodeId === null)
      throw new AppError(ErrorCode.McpToolNotAllowed, 'Project design tools require a project task node');
    return tasks.projectIdOf(attempt.taskId);
  }

  return [
    defineMcpTool({
      name: McpToolName.SearchDesigns,
      description: `${SEARCH_DESIGNS_DESCRIPTION} In a comparison task node only, send side: old to search the source project.`,
      allowedKinds: PROJECT_KINDS,
      input: searchTaskDesignsInputSchema,
      output: searchDesignsOutputSchema,
      handler: ({ side, ...input }, { attempt }) => {
        if (side !== ComparisonSide.Old) return queries.search(projectOf(attempt), input);
        if (attempt.taskId === null || attempt.nodeId === null)
          throw new AppError(ErrorCode.McpToolNotAllowed, 'Old-side design search requires a comparison task node');
        return queries.search(tasks.oldComparisonProject(attempt.taskId), input);
      },
    }),
    defineMcpTool({
      name: McpToolName.ListDesignFiles,
      description:
        'Find scanned files in the current design scope by case-insensitive path substring. Continue with nextOffset for the same query.',
      allowedKinds: DESIGN_ATTEMPT_KINDS,
      input: listDesignFilesInputSchema,
      output: listDesignFilesOutputSchema,
      handler: (input, { attempt }) => designs.listFiles(attempt, input),
    }),
    defineMcpTool({
      name: McpToolName.ReadDesignSection,
      description:
        READ_PROJECT_DESIGN_SECTION_DESCRIPTION +
        ' A design generation session instead supplies sectionId and the field named in its prompt.',
      allowedKinds: [...DESIGN_ATTEMPT_KINDS, ...PROJECT_KINDS],
      input: readSessionDesignSectionInputSchema,
      output: readSessionDesignSectionOutputSchema,
      handler: ({ designId, field, sectionId, offset }, { attempt }) => {
        if (isDesignAttemptKind(attempt.kind)) {
          if (field !== undefined) return designs.readSection(attempt, { field, sectionId, offset });
          throw new AppError(ErrorCode.ValidationFailed, 'A design session requires a section field');
        }
        const projectId = projectOf(attempt);
        if (designId === undefined) throw new AppError(ErrorCode.ValidationFailed, 'A project design ID is required');
        const page = queries.readProjectSection(projectId, { designId, sectionId, offset });
        if (attempt.kind === AttemptKind.Research && page.generated) {
          const { title, contentVersion, content } = page;
          knowledge.recordDesignRead(attempt, {
            designId,
            sectionId,
            offset: offset ?? 0,
            title,
            contentVersion,
            content,
            ...page[DESIGN_PAGE_BOUNDARIES],
          });
        }
        return page;
      },
    }),
    defineMcpTool({
      name: McpToolName.SubmitDesignOutline,
      description: 'Submit the complete project design outline and the authorized paths assigned to each section.',
      allowedKinds: [AttemptKind.DesignOutline],
      input: submitDesignOutlineInputSchema,
      output: submitDesignOutlineOutputSchema,
      handler: (input, { attempt }) => designs.submitOutline(attempt, input),
    }),
    defineMcpTool({
      name: McpToolName.SubmitDesignSection,
      description:
        'Submit one complete target section, with evidence-backed behaviors, optional submodules, analyzed files and diagrams. Quote exact source lines in code blocks.',
      allowedKinds: [AttemptKind.DesignGenerate, AttemptKind.DesignRevise],
      input: submitDesignSectionInputSchema,
      output: submitDesignSectionOutputSchema,
      handler: (input, { attempt }) => designs.submitSection(attempt, input),
    }),
    defineMcpTool({
      name: McpToolName.SubmitDesignReview,
      description: 'Submit the independent review of the target sections, with findings tied to source evidence.',
      allowedKinds: [AttemptKind.DesignReview],
      input: submitDesignReviewInputSchema,
      output: submitDesignReviewOutputSchema,
      handler: (input, { attempt }) => designs.submitReview(attempt, input),
    }),
  ];
}
