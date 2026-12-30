import { z } from 'zod';
import { themeIdSchema } from '../enums/ui.ts';
import { type ErrorInfo, errorInfoSchema } from '../errors/codes.ts';
import type { CompanionBridge } from './companion.ts';

export const browserShortcutSchema = z.enum(['j', 'k']);
export type BrowserShortcut = z.infer<typeof browserShortcutSchema>;

/**
 * How the next start looks before the backend (and so the settings) is up (28 §5.3): the theme the renderer applied
 * and whether to play the opening animation. Main keeps it in `<userData>/launch.json`.
 */
export const launchPreferencesSchema = z.object({ theme: themeIdSchema, intro: z.boolean() });
export type LaunchPreferences = z.infer<typeof launchPreferencesSchema>;

/** What the print view tells the hidden window that loaded it (23 §6.1): ready to print, or why it cannot render. */
export const printSettledSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: errorInfoSchema }),
]);
export type PrintSettled = z.infer<typeof printSettledSchema>;

/** A PDF export: where it was saved (null when the user cancelled the dialog), or why the PPT could not be printed. */
export type PdfExport = { ok: true; path: string | null } | { ok: false; error: ErrorInfo };

/**
 * What a website asks of the user's own tab (29 §5.4): HTTP authentication (Basic, NTLM, Negotiate, a proxy's) or a
 * client certificate. Main asks the renderer, which asks the user; the answer goes back to main only, never to the
 * backend, and nothing keeps it but Chromium's memory of the partition.
 */
const promptIdSchema = z.number().int();
export const browserPromptSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('login'),
    id: promptIdSchema,
    host: z.string(),
    personal: z.boolean().optional(),
    realm: z.string(),
    scheme: z.string(),
    isProxy: z.boolean(),
  }),
  z.object({
    kind: z.literal('certificate'),
    id: promptIdSchema,
    host: z.string(),
    personal: z.boolean().optional(),
    certificates: z.array(
      z.object({
        fingerprint: z.string(),
        subject: z.string(),
        issuer: z.string(),
        /** Seconds since the epoch, as Electron gives it. */
        validExpiry: z.number(),
      }),
    ),
  }),
]);
export type BrowserPrompt = z.infer<typeof browserPromptSchema>;
type Unasked<P> = P extends unknown ? Omit<P, 'id' | 'kind'> : never;
export type BrowserLoginPrompt = Unasked<Extract<BrowserPrompt, { kind: 'login' }>>;
export type BrowserCertificatePrompt = Unasked<Extract<BrowserPrompt, { kind: 'certificate' }>>;

export const browserCredentialsSchema = z.object({ username: z.string(), password: z.string() });
export type BrowserCredentials = z.infer<typeof browserCredentialsSchema>;

/** The user's answer: null cancels (the page gets the 401, or goes on without a certificate). */
export const browserPromptAnswerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('login'), id: promptIdSchema, credentials: browserCredentialsSchema.nullable() }),
  z.object({ kind: z.literal('certificate'), id: promptIdSchema, fingerprint: z.string().nullable() }),
]);
export type BrowserPromptAnswer = z.infer<typeof browserPromptAnswerSchema>;

/** Capabilities the Electron preload exposes to the renderer as `window.aw`. */
export interface AwBridge {
  companion: CompanionBridge;
  apiToken: string;
  appVersion: string;
  getPathForFile(file: File): string;
  selectDirectory(defaultPath?: string): Promise<string | null>;
  openExternal(url: string): Promise<void>;
  revealInFinder(path: string): Promise<void>;
  /** Opens a file the assistant wrote with the system's default app (39 §8.2); main refuses any other path. */
  openPath(path: string): Promise<void>;
  /**
   * Prints a PPT's print view (`/ppt/:id/print`) to PDF in a hidden window and saves it where the user chooses
   * (23 §6.1).
   */
  exportPdf(deckId: string, fileName: string): Promise<PdfExport>;
  /** Saves bytes made in the renderer (a .pptx, 23 §6.2) where the user chooses; null when cancelled. */
  saveFile(fileName: string, bytes: Uint8Array): Promise<string | null>;
  /** The print view rendered every page with its fonts, or could not (the PPT is gone, the backend failed). */
  printSettled(result: PrintSettled): void;
  /** Remembers the applied theme and the opening-animation setting for the next start (28 §5.3). */
  setLaunchPreferences(preferences: LaunchPreferences): void;
  /** The user's own browser tabs (29 §8.1), opened by the backend; only user-facing tabs answer. */
  browser: {
    onShortcut(listener: (key: BrowserShortcut) => void): () => void;
    /** Puts the tab over this area of the window (CSS pixels), or takes it off the window with null. */
    place(tabId: string, rect: BrowserRect | null): void;
    setWatchZoom(tabId: string, zoom: BrowserWatchZoom): void;
    personal(action: PersonalBrowserAction): void;
    back(tabId: string): void;
    forward(tabId: string): void;
    reload(tabId: string): void;
    openDevTools(tabId: string): void;
    /** A website asks the user's tab for a login or a certificate (29 §5.4); answered with `answerPrompt`. */
    onPrompt(listener: (prompt: BrowserPrompt) => void): () => void;
    answerPrompt(answer: BrowserPromptAnswer): void;
  };
}

/** An area of the window, as the renderer measures it; main parses it like any input from the renderer. */
export const browserRectSchema = z.object({
  accent: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
  x: z.number().int(),
  y: z.number().int(),
  width: z.number().int().min(0),
  height: z.number().int().min(0),
});
export type BrowserRect = z.infer<typeof browserRectSchema>;

export const BROWSER_WATCH_ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
export const browserWatchZoomSchema = z.literal(BROWSER_WATCH_ZOOMS).or(z.literal('fit'));
export type BrowserWatchZoom = z.infer<typeof browserWatchZoomSchema>;

/** Path of a PPT's print view, the page the hidden window prints (23 §6.1). */
export const pptPrintPath = (deckId: string) => `/ppt/${encodeURIComponent(deckId)}/print`;

export const personalBrowserActionSchema = z.discriminatedUnion('kind', [
  /** 仅确认主进程为当前失败页面给出的证书。网页和后端都没有这个入口。 */
  z.object({ kind: z.literal('trustCertificate'), tabId: z.string(), certificateId: z.string() }),
  z.object({ kind: z.literal('zoom'), tabId: z.string(), factor: z.number().min(0.25).max(5) }),
  z.object({ kind: z.literal('detach'), tabId: z.string(), detached: z.boolean() }),
  z.object({ kind: z.literal('cancel'), downloadId: z.string() }),
]);
export type PersonalBrowserAction = z.infer<typeof personalBrowserActionSchema>;
