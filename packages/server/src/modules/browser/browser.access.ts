import { randomUUID } from 'node:crypto';
import {
  AppError,
  type AssistantConversationDTO,
  type BrowserPolicy,
  type BrowserPortEvent,
  BrowserTabKind,
  ErrorCode,
  type PersonalAccess,
  SiteAccess,
  type setPersonalAccessOp,
  urlAccess,
} from '@aw/shared';
import { z } from 'zod';
import type { Clock } from '../../core/clock.ts';
import type { SettingsService } from '../settings/index.ts';
import { isolatedValue, isolatedWorld } from './browser.capture.ts';
import type { createBrowserControl } from './browser.control.ts';
import { redact } from './browser.redact.ts';
import type { Tab } from './browser.tab.ts';

export const personalPolicy: BrowserPolicy = {
  previewOrigins: [],
  sites: [{ pattern: '*', access: SiteAccess.Interact, queryPaths: [] }],
};
export type PersonalDependencies = {
  control: ReturnType<typeof createBrowserControl>;
  settings: SettingsService;
  assistantContext: (id: string) => Pick<AssistantConversationDTO, 'workspace' | 'agent'>;
  loginUrl: (url: string) => boolean;
};
const challenge = 'input[type=password],input[autocomplete=one-time-code]';

export async function watchLogin(tab: Tab) {
  const worldName = 'aw-evidence';
  await tab.cdp('Runtime.addBinding', { name: 'awLogin', executionContextName: worldName });
  await tab.cdp('Page.addScriptToEvaluateOnNewDocument', {
    worldName,
    source: `
    if(window.top===window){
      let shown=false;
      new MutationObserver(()=>{
        const login=Boolean(document.querySelector('${challenge}'));
        if(login&&!shown)awLogin('');
        shown=login;
      }).observe(document,{childList:true,subtree:true,attributes:true,attributeFilter:['type','autocomplete']});
    }
  `,
  });
}

/** 会话、标签和真实主框架来源一致时才可读取或操作。授权只驻留在当前进程。 */
export function createPersonalAccess(
  { settings, assistantContext, control, loginUrl }: PersonalDependencies,
  clock: Clock,
  changed: () => void,
) {
  type Grant = { info: PersonalAccess; tab: Tab };
  let current: Grant | null = null;
  function revoke() {
    const grant = current;
    if (!grant) return Promise.resolve();
    current = null;
    grant.tab.changeOwnership();
    changed();
    return control.revoke(grant.info.conversationId);
  }
  function checkSite(tab: Tab, origin: string, conversationId: string, editing: boolean) {
    const site = urlAccess(tab.url(), { previewOrigins: [], sites: settings.get('browser.sites') });
    const { agent } = assistantContext(conversationId);
    if (
      !site ||
      site.tab !== BrowserTabKind.Site ||
      new URL(tab.url()).origin !== origin ||
      (editing && (site.access !== SiteAccess.Interact || (agent && agent.role !== 'build')))
    )
      throw new AppError(ErrorCode.BrowserSiteNotAllowed, 'Allow this site and agent before sharing');
    if (loginUrl(tab.url()) || tab.credentialsAsked())
      throw new AppError(ErrorCode.BrowserLoginRequired, 'Sign in first');
  }
  async function checkPage(tab: Tab) {
    const context = await isolatedWorld(tab);
    if (await isolatedValue(tab, context, `Boolean(document.querySelector('${challenge}'))`))
      throw new AppError(ErrorCode.BrowserLoginRequired, 'Sign in first');
  }
  async function verify(grant: Grant) {
    const { tab, info } = grant;
    if (current !== grant || info.mode === 'manual')
      throw new AppError(ErrorCode.BrowserNotOpen, 'Personal access ended');
    try {
      checkSite(tab, info.origin, info.conversationId, info.mode === 'control');
      await checkPage(tab);
      if (current !== grant || grant.info !== info)
        throw new AppError(ErrorCode.BrowserNotOpen, 'Personal access changed');
      checkSite(tab, info.origin, info.conversationId, info.mode === 'control');
    } catch (error) {
      if (current === grant && grant.info === info) void revoke();
      throw error;
    }
  }
  const validUrl = (grant: Grant, url: string) =>
    URL.canParse(url) && new URL(url).origin === grant.info.origin && !loginUrl(url);
  function receive(event: BrowserPortEvent) {
    const grant = current;
    if (!grant || event.type === 'browser.unownedBlocked' || grant.tab.tabId !== event.tabId) return;
    if (
      event.type === 'browser.gone' ||
      event.type === 'browser.personalChallenge' ||
      event.type === 'browser.certificateRefused'
    )
      void revoke();
    if (event.type !== 'browser.cdpEvent') return;
    const { method, params } = event;
    if (method === 'Runtime.bindingCalled' && z.object({ name: z.literal('awLogin') }).safeParse(params).success)
      void revoke();
    if (method === 'Page.frameNavigated') {
      const { frame } = z
        .object({ frame: z.object({ parentId: z.string().optional(), url: z.string() }) })
        .parse(params);
      if (!frame.parentId && !validUrl(grant, frame.url)) void revoke();
    }
    if (method === 'Page.navigatedWithinDocument' || method === 'Page.loadEventFired')
      queueMicrotask(() => {
        if (current === grant && !validUrl(grant, grant.tab.url())) void revoke();
      });
    if (method === 'Network.responseReceived') {
      const { response } = z.object({ response: z.object({ status: z.number() }) }).parse(params);
      if ([401, 407].includes(response.status)) void revoke();
    }
  }
  return {
    receive,
    revoke,
    recheckSite() {
      if (!current) return;
      const { tab, info } = current;
      try {
        checkSite(tab, info.origin, info.conversationId, info.mode !== 'read');
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        void revoke();
      }
    },
    info: () => current?.info ?? null,
    has: (id: string) => current?.info.conversationId === id,
    async beforeNavigation(tab: Tab, url: string) {
      if (current?.tab === tab && (current.info.mode === 'control' || !validUrl(current, url))) await revoke();
    },
    async set(tab: Tab, input: z.infer<typeof setPersonalAccessOp.input>['change']) {
      if ('grantId' in input) {
        const grant = current;
        if (!grant || grant.info.id !== input.grantId || grant.tab !== tab)
          throw new AppError(ErrorCode.BrowserRefStale, 'Personal access changed');
        if (input.action === 'revoke') return revoke();
        const take = input.action === 'take';
        if (!take) {
          checkSite(tab, grant.info.origin, grant.info.conversationId, true);
          await checkPage(tab);
        }
        if (current !== grant) throw new AppError(ErrorCode.BrowserRefStale, 'Personal access changed');
        const handoff = control.handoff(grant.info.conversationId, tab.tabId, take);
        if (take) {
          grant.info = { ...grant.info, mode: 'manual' };
          changed();
        }
        try {
          await handoff;
          if (current === grant && !take) {
            grant.info = { ...grant.info, mode: 'control' };
            changed();
          }
        } catch (error) {
          if (current === grant) await revoke();
          throw error;
        }
        return;
      }
      const { conversationId, action } = input;
      if (!URL.canParse(tab.url())) throw new AppError(ErrorCode.BrowserNotOpen, 'Open a personal page first');
      const origin = new URL(tab.url()).origin;
      checkSite(tab, origin, conversationId, action === 'control');
      const previous = current;
      await checkPage(tab);
      if (current !== previous || input.documentId !== String(tab.documentVersion()))
        throw new AppError(ErrorCode.BrowserRefStale, 'The selected document changed');
      await revoke();
      if (current || input.documentId !== String(tab.documentVersion()))
        throw new AppError(ErrorCode.BrowserRefStale, 'The selected document changed');
      const grant: Grant = {
        tab,
        info: { id: randomUUID(), tabId: tab.tabId, origin, conversationId, mode: action, at: clock.now() },
      };
      current = grant;
      changed();
      try {
        if (action === 'control')
          await control.enable(conversationId, {
            tab,
            origin,
            restore: () => personalPolicy,
            verify: () => verify(grant),
            redact,
          });
        await verify(grant);
      } catch (error) {
        if (current === grant) await revoke();
        throw error;
      }
    },
    async read(id: string) {
      const grant = current;
      if (!grant || id !== grant.info.conversationId)
        throw new AppError(ErrorCode.BrowserNotOpen, 'No personal tab shared');
      const { tab } = grant;
      const version = tab.ownershipVersion();
      await verify(grant);
      const settled = await tab.settle();
      const snapshot = await tab.snapshot();
      await verify(grant);
      if (version !== tab.ownershipVersion()) throw new AppError(ErrorCode.BrowserNotOpen, 'Personal access changed');
      return { ...snapshot, settled, tab: BrowserTabKind.Site, viewport: tab.viewport.preset };
    },
  };
}
