import {
  API_PREFIX,
  type CreateDeckTemplateRequest,
  createDeckTemplateOp,
  DECK_TEMPLATE_NAME_HEADER,
  DECK_TEMPLATE_ROLES,
  type DeckTemplateDTO,
  type DeckTemplateParseResultDTO,
  type DeckTemplateRole,
  deckTemplateParseResultSchema,
  deleteDeckTemplateOp,
  errorResponseSchema,
  listDeckTemplatesOp,
  type UpdateDeckTemplateRequest,
  updateDeckTemplateOp,
} from '@aw/shared';
import { type QueryClient, queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, apiToken, callOperation, getImageDataUrl } from '../../api/client.ts';
import { queryKeys } from '../../api/query-keys.ts';

/** A saved imported PPT template together with its loaded per-role chrome data URLs. */
export type ResolvedDeckTemplate = {
  template: DeckTemplateDTO;
  assets: Partial<Record<DeckTemplateRole, string>>;
};

export const deckTemplatesQuery = queryOptions({
  queryKey: queryKeys.deckTemplates,
  queryFn: async () => (await callOperation(listDeckTemplatesOp, {})).items,
});

export function templateAssetUrl(templateId: string, role: DeckTemplateRole): string {
  return `${API_PREFIX}/deck-templates/${encodeURIComponent(templateId)}/assets/${role}`;
}

export function draftCandidatePreviewUrl(draftId: string, candidateId: string): string {
  return `${API_PREFIX}/deck-templates/drafts/${encodeURIComponent(draftId)}/candidates/${encodeURIComponent(candidateId)}/preview`;
}

async function loadTemplateAssets(template: DeckTemplateDTO): Promise<Partial<Record<DeckTemplateRole, string>>> {
  const entries = await Promise.all(
    DECK_TEMPLATE_ROLES.map(async (role) => {
      const spec = template.roles[role];
      if (spec === null || !spec.hasImage) return [role, undefined] as const;
      const dataUrl = await getImageDataUrl(templateAssetUrl(template.id, role));
      return [role, dataUrl] as const;
    }),
  );
  const assets: Partial<Record<DeckTemplateRole, string>> = {};
  for (const [role, url] of entries) {
    if (url !== undefined) assets[role] = url;
  }
  return assets;
}

export const deckTemplateAssetsQuery = (template: DeckTemplateDTO) =>
  queryOptions({
    queryKey: queryKeys.deckTemplateAssets(template.id, template.updatedAt),
    queryFn: () => loadTemplateAssets(template),
    staleTime: Number.POSITIVE_INFINITY,
  });

/** Loads one saved template and all its chrome assets as data URLs for preview, play, print, and export. */
export function useResolvedDeckTemplate(templateId: string | null | undefined): {
  resolved: ResolvedDeckTemplate | null;
  isLoading: boolean;
  error: Error | null;
} {
  const list = useQuery(deckTemplatesQuery);
  const template = templateId ? (list.data?.find((t) => t.id === templateId) ?? null) : null;
  const assets = useQuery({
    queryKey: template ? queryKeys.deckTemplateAssets(template.id, template.updatedAt) : ['deck-templates', 'none'],
    queryFn: () => (template ? loadTemplateAssets(template) : Promise.resolve({})),
    enabled: template !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });

  if (templateId === null || templateId === undefined) return { resolved: null, isLoading: false, error: null };
  if (list.isError) return { resolved: null, isLoading: false, error: list.error };
  if (list.isPending) return { resolved: null, isLoading: true, error: null };
  if (template === null) return { resolved: null, isLoading: false, error: null };
  if (assets.isError) return { resolved: null, isLoading: false, error: assets.error };
  if (assets.isPending) return { resolved: { template, assets: {} }, isLoading: true, error: null };
  return { resolved: { template, assets: assets.data }, isLoading: false, error: null };
}

/** Imperatively fetches the latest template metadata and chrome assets (used during PPTX export). */
export async function fetchResolvedDeckTemplate(
  qc: QueryClient,
  templateId: string | null,
): Promise<ResolvedDeckTemplate | null> {
  if (templateId === null) return null;
  const templates = await qc.fetchQuery(deckTemplatesQuery);
  const template = templates.find((t) => t.id === templateId);
  if (template === undefined) return null;
  const assets = await qc.fetchQuery(deckTemplateAssetsQuery(template));
  return { template, assets };
}

/** Uploads a `.pptx` or `.potx` file to the auto-parser and returns draft candidates + auto assignments. */
export async function parseDeckTemplateFile(file: File): Promise<DeckTemplateParseResultDTO> {
  const res = await fetch(`${API_PREFIX}/deck-templates/parse`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken()}`,
      'Content-Type': 'application/octet-stream',
      [DECK_TEMPLATE_NAME_HEADER]: encodeURIComponent(file.name),
    },
    body: await file.arrayBuffer(),
  });
  if (!res.ok) throw new ApiError(res.status, errorResponseSchema.parse(await res.json()).error);
  return deckTemplateParseResultSchema.parse(await res.json());
}

export function useCreateDeckTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDeckTemplateRequest) => callOperation(createDeckTemplateOp, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.deckTemplates }),
  });
}

export function useUpdateDeckTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateDeckTemplateRequest) => callOperation(updateDeckTemplateOp, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.deckTemplates }),
  });
}

export function useDeleteDeckTemplate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => callOperation(deleteDeckTemplateOp, { id }),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.deckTemplates }),
        qc.invalidateQueries({ queryKey: queryKeys.decks }),
      ]),
  });
}
