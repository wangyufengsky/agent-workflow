import {
  DesignDiagramKind,
  DesignEvidenceClass,
  designTransactionSchema,
  type SubmitDesignSectionInput,
} from '@aw/shared';
import type { DesignSubmissions } from '../../designs/index.ts';

export function submittedTransactionSection({ sectionId, blocks }: Record<string, unknown>) {
  return typeof sectionId === 'string' &&
    Array.isArray(blocks) &&
    blocks.some((block) => designTransactionSchema.safeParse(block).success)
    ? sectionId
    : undefined;
}

/** 章节和模板只来自活动的设计尝试。示例保留完整的相互引用，纠错时不能把交易档案简化成一段文字。 */
export function designSubmissionGuide({ sectionId, transaction }: ReturnType<DesignSubmissions['sectionTarget']>) {
  const location = { relPath: 'example/main.ts', lineStart: 1, lineEnd: 1 };
  const evidence = [{ evidenceClass: DesignEvidenceClass.Static, ...location }];
  const example: SubmitDesignSectionInput = {
    sectionId: sectionId ?? '<target section ID from this run>',
    summary: '<your section summary>',
    blocks: [
      { type: 'markdown', markdown: 'The example module exports a flag.', evidence },
      { type: 'code', language: 'typescript', ...location, code: 'export const enabled = true;' },
    ],
    files: [],
    diagrams: [],
  };
  let instructions =
    'The example is fictional. Use only files and lines you verified. List a file in files only if this chapter owns its details. You can cite authorized lines of files owned by another chapter without listing them again.';
  if (transaction) {
    const id = 'lookup';
    const title = 'Look up an order';
    example.blocks = [
      { type: 'transaction', title, diagramId: id, evidence },
      { type: 'diagram_ref', diagramId: id },
      {
        type: 'code',
        language: 'typescript',
        ...location,
        code: 'export const lookup = (id: string) => orders.get(id);',
      },
    ];
    example.diagrams.push({
      id,
      kind: DesignDiagramKind.BusinessFlow,
      title,
      nodes: [
        { id: 'entry', label: 'Receive order ID' },
        { id: 'read', label: 'Look up order' },
      ],
      edges: [
        {
          id: 'lookup-read',
          from: 'entry',
          to: 'read',
          kind: 'call',
          evidenceClass: DesignEvidenceClass.Static,
          evidencePath: location.relPath,
          lineStart: location.lineStart,
          lineEnd: location.lineEnd,
        },
      ],
    });
    instructions +=
      ' For each verified business entry point covered here, include a transaction block with its own business_flow diagram and entry evidence. If another chapter owns a file, remove its ownership claim from files and any submodule assignment. Keep verified transactions, authorized evidence, diagrams and matching diagramId references. If no entry point was found, explain what you checked and what is missing.';
  }
  return {
    example,
    instructions:
      instructions +
      ' Keep the complete chapter when correcting errors. Check the reported relPath with read or grep. Use 1-based inclusive lines within fileLineCount. Copy exact text including indentation without displayed line numbers. If recall returns NOT_FOUND, read the source again. Never guess a range or downgrade evidence to pass validation.',
  };
}
