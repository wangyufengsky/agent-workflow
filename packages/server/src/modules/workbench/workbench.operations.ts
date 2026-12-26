import {
  appendWorkbenchJournalOp,
  arrangeWorkbenchTomorrowOp,
  carryOverWorkbenchTodosOp,
  deleteWorkbenchNoteOp,
  deleteWorkbenchReportOp,
  deleteWorkbenchTemplateOp,
  deleteWorkbenchTodoOp,
  exportWorkbenchMarkdownOp,
  finalizeWorkbenchReportOp,
  generateWorkbenchReportOp,
  getWorkbenchActivityOp,
  getWorkbenchDayOp,
  getWorkbenchReportOp,
  listWorkbenchNotesOp,
  listWorkbenchReportsOp,
  listWorkbenchTemplatesOp,
  listWorkbenchTodosOp,
  previewWorkbenchExportOp,
  reopenWorkbenchReportOp,
  saveWorkbenchJournalOp,
  saveWorkbenchNoteOp,
  saveWorkbenchReportDraftOp,
  searchWorkbenchOp,
  updateWorkbenchReportOp,
  upsertWorkbenchTemplateOp,
  upsertWorkbenchTodoOp,
} from '@aw/shared';
import { implement, type OperationImpl } from '../../core/operations/operations.ts';
import type { WorkbenchService } from './workbench.service.ts';

export function workbenchOperations(service: WorkbenchService): OperationImpl[] {
  return [
    implement(getWorkbenchDayOp, ({ date }) => service.getDay(date)),
    implement(getWorkbenchActivityOp, ({ projectIds, ...input }) =>
      service.getActivity({
        ...input,
        ...(projectIds && { projectIds: projectIds.split(',').filter(Boolean) }),
      }),
    ),
    implement(listWorkbenchTodosOp, ({ ids, ...filter }) => ({
      items: service.listTodos({ ...filter, ...(ids && { ids: ids.split(',') }) }),
    })),
    implement(listWorkbenchNotesOp, (filter) => ({ items: service.listNotes(filter) })),
    implement(listWorkbenchReportsOp, (filter) => ({ items: service.listReports(filter) })),
    implement(getWorkbenchReportOp, ({ id }) => service.getReport(id)),
    implement(listWorkbenchTemplatesOp, ({ kind }) => ({ items: service.listTemplates(kind) })),
    implement(searchWorkbenchOp, ({ q, limit }) => service.search(q, limit)),
    implement(appendWorkbenchJournalOp, (input) => service.appendJournal(input)),
    implement(upsertWorkbenchTodoOp, (input) => service.upsertTodo(input)),
    implement(saveWorkbenchNoteOp, (input) => service.saveNote(input)),
    implement(saveWorkbenchReportDraftOp, (input) => service.saveReportDraft(input)),
    implement(upsertWorkbenchTemplateOp, (input) => service.upsertTemplate(input)),
    implement(finalizeWorkbenchReportOp, ({ id, updatedAt }) => service.finalizeReport(id, updatedAt)),
    implement(deleteWorkbenchTodoOp, ({ id }) => {
      service.deleteTodo(id);
    }),
    implement(deleteWorkbenchNoteOp, ({ id }) => {
      service.deleteNote(id);
    }),
    implement(deleteWorkbenchTemplateOp, ({ id }) => {
      service.deleteTemplate(id);
    }),
    implement(saveWorkbenchJournalOp, (input) => service.saveJournal(input)),
    implement(carryOverWorkbenchTodosOp, (input) => ({ items: service.carryOverTodos(input) })),
    implement(arrangeWorkbenchTomorrowOp, (input) => service.arrangeTomorrow(input)),
    implement(updateWorkbenchReportOp, (input) => service.updateReport(input)),
    implement(reopenWorkbenchReportOp, ({ id }) => service.reopenReport(id)),
    implement(deleteWorkbenchReportOp, ({ id }) => {
      service.deleteReport(id);
    }),
    implement(generateWorkbenchReportOp, (input) => service.generateReport(input)),
    implement(previewWorkbenchExportOp, () => service.previewExport()),
    implement(exportWorkbenchMarkdownOp, ({ targetDir, overwrite }) => service.exportMarkdown(targetDir, overwrite)),
  ];
}
