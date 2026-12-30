import { AppError, type BrowserPortEvent, type BrowserPortOp, ErrorCode } from '@aw/shared';

/**
 * Where browser tabs live (29 §5.2, an extension point of 03 §4.2): Electron main in the desktop app, a Chromium of
 * playwright-core in development and tests. Requests and events are those of `shared/contracts/browser-port.ts`.
 */
export type BrowserHost = {
  request(op: BrowserPortOp): Promise<unknown>;
  onEvent(listener: (event: BrowserPortEvent) => void): () => void;
};

/** The CDP events the browser module listens to; a host that cannot forward every event forwards these. */
export const BROWSER_CDP_EVENTS = [
  'Page.loadEventFired',
  'Page.frameNavigated',
  'Page.navigatedWithinDocument',
  'Runtime.bindingCalled',
  'Overlay.inspectNodeRequested',
  'Overlay.inspectModeCanceled',
  'Page.frameStartedNavigating',
  'Page.javascriptDialogOpening',
  'Runtime.exceptionThrown',
  'Runtime.consoleAPICalled',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
] as const;

/** 独立后端没有可更新的浏览器分区，实际使用浏览器时明确失败。 */
export const unavailableBrowserHost: BrowserHost = {
  request: async (op) => {
    if (op.kind === 'setCertificates') return null;
    throw new AppError(ErrorCode.InternalError, 'No browser in this process');
  },
  onEvent: () => () => {},
};
