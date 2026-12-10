import { createHash } from 'node:crypto';
import {
  AppError,
  type DesignBlock,
  type DesignEvidence,
  DesignEvidenceClass,
  type DesignSearchItem,
  type DesignStatus,
  ErrorCode,
  LIST_PAGE_DEFAULT,
  type ReadProjectDesignSectionInput,
  type SearchDesignsInput,
} from '@aw/shared';
import { designSectionField, designTextPage } from './designs.prompt-section.ts';
import type { createDesignsRepo, DesignSection, ProjectDesign } from './designs.repo.ts';

type Repo = ReturnType<typeof createDesignsRepo>;
const SNIPPET_CHARS = 160;

function evidenceMaterial(evidence: readonly DesignEvidence[]) {
  const paths: string[] = [];
  const text: string[] = [];
  for (const entry of evidence) {
    if (entry.evidenceClass === DesignEvidenceClass.Static) paths.push(entry.relPath);
    else text.push(entry.rationale);
  }
  return { paths, text };
}

function blockMaterial(block: DesignBlock): { text: string[]; paths: string[] } {
  switch (block.type) {
    case 'submodule': {
      const text = block.behaviors.flatMap(({ title, markdown }) => [title, markdown]);
      const evidence = evidenceMaterial(block.behaviors.flatMap((behavior) => behavior.evidence));
      return { text: [block.summary, ...text, ...evidence.text], paths: [...block.files, ...evidence.paths] };
    }
    case 'transaction': {
      const traces = [...(block.fields ?? []), ...(block.boundaries ?? [])];
      const details = [block.code, block.channel, block.version, block.scenario].filter((text) => text !== undefined);
      const evidence = evidenceMaterial([...block.evidence, ...traces.flatMap((trace) => trace.evidence)]);
      return {
        text: [...details, ...traces.flatMap(({ name, description }) => [name, description]), ...evidence.text],
        paths: evidence.paths,
      };
    }
    case 'markdown': {
      const evidence = evidenceMaterial(block.evidence ?? []);
      return { text: [block.markdown, ...evidence.text], paths: evidence.paths };
    }
    case 'table':
      return {
        text: [...block.columns, ...block.rows.flat(), ...(block.caption === undefined ? [] : [block.caption])],
        paths: [],
      };
    case 'code':
      return { text: [block.code], paths: [block.relPath] };
    case 'callout':
      return { text: [block.body], paths: [] };
    case 'diagram_ref':
      return { text: [], paths: [] };
  }
}

function matchingTable(blocks: readonly DesignBlock[], body: readonly string[], query: string) {
  // 完整匹配只检查表名列、显式表名标记和可识别的 SQL 表位。
  const tableReference =
    /(?:\b(?:(?:create|alter|drop|truncate)\s+table(?:\s+if\s+(?:not\s+)?exists)?|insert\s+into|update)\s+|表名\s*[：:]\s*)([\p{L}\p{N}_$.\x60"[\]]+)/giu;
  const queryTable = /\b(?:from|join)\s+([\p{L}\p{N}_$.\x60"[\]]+)/giu;
  for (const text of body) {
    const names = /\b(?:select|delete)\b/iu.test(text)
      ? [...text.matchAll(tableReference), ...text.matchAll(queryTable)]
      : text.matchAll(tableReference);
    for (const [, name] of names) {
      if (name !== undefined && name.replace(/[\x60"[\]]/g, '').toLowerCase() === query) return name;
    }
  }
  for (const block of blocks) {
    if (block.type !== 'table') continue;
    const column = block.columns.findIndex((name) => /^(?:表名|table(?: name)?)$/iu.test(name.trim()));
    if (column === -1) continue;
    const name = block.rows.map((row) => row[column]).find((value) => value?.trim().toLowerCase() === query);
    if (name !== undefined) return name;
  }
  return undefined;
}

function sectionMatch(section: DesignSection, paths: readonly string[], query: string) {
  const blocks = section.blocks ?? [];
  const material = blocks.map(blockMaterial);
  const sectionPaths = [...section.scopePaths, ...paths, ...material.flatMap((item) => item.paths)];
  const exact = sectionPaths.find((path) => path.toLowerCase() === query);
  if (exact !== undefined) return { rank: 0, snippet: exact };
  for (const block of blocks) {
    if (block.type === 'transaction' && block.code?.toLowerCase() === query) return { rank: 0, snippet: block.code };
  }
  const body = [section.summary, ...material.flatMap((item) => item.text)];
  const headings = [
    section.title,
    ...blocks.flatMap((block) => ('title' in block && block.title ? [block.title] : [])),
  ];
  const snippet = (text: string) => {
    const start = Math.max(0, text.toLowerCase().indexOf(query) - Math.floor(SNIPPET_CHARS / 4));
    return Array.from(text.slice(start, start + SNIPPET_CHARS * 2))
      .slice(0, SNIPPET_CHARS)
      .join('');
  };
  const table = matchingTable(blocks, body, query);
  if (table !== undefined) return { rank: 0, snippet: table };
  const title = headings.find((text) => text.toLowerCase().includes(query));
  if (title !== undefined) return { rank: 1, snippet: snippet(title) };
  const match = [...body, ...sectionPaths].find((text) => text.toLowerCase().includes(query));
  return match === undefined ? undefined : { rank: 2, snippet: snippet(match) };
}

function searchItem(design: ProjectDesign, status: DesignStatus, section?: DesignSection): DesignSearchItem {
  return {
    designId: design.id,
    designTitle: design.title,
    sectionId: section === undefined ? null : section.id,
    title: section === undefined ? design.title : section.title,
    templateKey: design.templateKey,
    baselineSha: design.sourceSnapshot.commitSha,
    status,
    generated: section === undefined ? null : section.blocks !== null,
    snippet: null,
  };
}

export function searchDesignPages(
  repo: Repo,
  designs: ProjectDesign[],
  statusOf: (design: ProjectDesign) => DesignStatus,
  input: SearchDesignsInput,
) {
  const query = input.query?.toLowerCase();
  const page = input.page ?? 1;
  const offset = (page - 1) * LIST_PAGE_DEFAULT;
  const rows =
    query === undefined
      ? designs
          .toSorted((a, b) => a.templateKey.localeCompare(b.templateKey))
          .map((design) => searchItem(design, statusOf(design)))
      : searchSections(repo, designs, statusOf, query);
  return {
    items: rows.slice(offset, offset + LIST_PAGE_DEFAULT),
    nextPage: offset + LIST_PAGE_DEFAULT < rows.length ? page + 1 : null,
  };
}

function searchSections(
  repo: Repo,
  designs: ProjectDesign[],
  statusOf: (design: ProjectDesign) => DesignStatus,
  query: string,
) {
  const ids = designs.map(({ id }) => id);
  const sections = Map.groupBy(repo.searchSections(ids), ({ designId }) => designId);
  const paths = Map.groupBy(repo.searchPaths(ids), ({ designId }) => designId);
  return designs
    .flatMap((design) => {
      const status = statusOf(design);
      const sectionPaths = Map.groupBy(paths.get(design.id) ?? [], ({ sectionId }) => sectionId);
      const found = (sections.get(design.id) ?? []).flatMap((section) => {
        const files = (sectionPaths.get(section.id) ?? []).map(({ relPath }) => relPath);
        const match = sectionMatch(section, files, query);
        return match === undefined ? [] : [{ ...match, item: searchItem(design, status, section) }];
      });
      const unassigned = sectionPaths.get(null)?.find(({ relPath }) => relPath.toLowerCase() === query);
      if (
        unassigned !== undefined &&
        !found.some(({ rank, snippet }) => rank === 0 && snippet.toLowerCase() === query)
      ) {
        found.push({ rank: 0, snippet: unassigned.relPath, item: searchItem(design, status) });
      }
      if (found.length === 0 && design.title.toLowerCase().includes(query)) {
        return [{ rank: 1, snippet: design.title, item: searchItem(design, status) }];
      }
      return found;
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ item, snippet }) => ({ ...item, snippet }));
}

export const DESIGN_PAGE_BOUNDARIES = Symbol('design page boundaries');

function designPageBoundaries(json: string, offset: number, end: number) {
  let inString = false;
  let skip = 0;
  for (const token of json.matchAll(/"(?:[^"\\]|\\[\s\S])*"/g)) {
    if (token.index >= end) break;
    const tokenEnd = token.index + token[0].length;
    if (token.index < offset && offset < tokenEnd) {
      inString = true;
      for (const escaped of token[0].matchAll(/\\(?:u[\da-f]{4}|.)/g)) {
        const start = token.index + escaped.index;
        const escapeEnd = start + escaped[0].length;
        if (start < offset && offset < escapeEnd) skip = escapeEnd - offset;
      }
    }
    if (tokenEnd >= end) return { inString, skip, endsInKey: json[tokenEnd] === ':' };
  }
  return { inString, skip, endsInKey: false };
}

export function readProjectDesignPage(
  repo: Repo,
  projectId: string,
  { designId, sectionId, offset = 0 }: ReadProjectDesignSectionInput,
) {
  const design = repo.findDesign(designId);
  const section = design?.projectId === projectId ? repo.findSection(designId, sectionId) : undefined;
  if (section === undefined) throw new AppError(ErrorCode.NotFound, 'Project design section not found');
  const { title, summary, blocks } = section;
  const generated = blocks !== null;
  const body = generated
    ? {
        summary,
        blocks,
        files: designSectionField(repo, section, 'files'),
        diagrams: designSectionField(repo, section, 'diagrams'),
      }
    : null;
  const contentVersion = createHash('sha256').update(JSON.stringify({ title, body })).digest('hex');
  const json = JSON.stringify(body);
  const page = designTextPage(json, offset);
  return {
    title,
    generated,
    contentVersion,
    ...page,
    get [DESIGN_PAGE_BOUNDARIES]() {
      return designPageBoundaries(json, offset, offset + page.content.length);
    },
  };
}
