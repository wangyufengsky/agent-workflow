import type { BrowserPortOp } from '@aw/shared';
import { BaseWindow, View, type WebContentsView } from 'electron';

type Target = NonNullable<Extract<BrowserPortOp, { kind: 'indicate' }>['target']>;
type Scale = { x: number; y: number; scale: number };

/** 页签的真实视口坐标，换算到宿主窗口的 DIP。标记不进入网站、业务截图或网页的可访问树。 */
export function indicateTarget(
  parent: BaseWindow,
  view: WebContentsView,
  target: Target,
  accent: string,
  placement?: Scale,
) {
  const bounds = view.getBounds();
  const { x, y, scale } = placement ?? { x: 0, y: 0, scale: view.webContents.getZoomFactor() };
  const left = Math.max(0, Math.round((target.x - x) * scale));
  const top = Math.max(0, Math.round((target.y - y) * scale));
  const width = Math.min(bounds.width, Math.round((target.x + target.width - x) * scale)) - left;
  const height = Math.min(bounds.height, Math.round((target.y + target.height - y) * scale)) - top;
  if (width < 1 || height < 1) return;
  const origin = parent.getContentBounds();
  // 使用无网页内容的原生透明子窗口，避免盖住用户的点击或抢走键盘焦点。
  const layer = new BaseWindow({
    parent,
    show: false,
    frame: false,
    transparent: true,
    focusable: false,
    hasShadow: false,
    skipTaskbar: true,
    x: origin.x + bounds.x + left,
    y: origin.y + bounds.y + top,
    width,
    height,
  });
  layer.setIgnoreMouseEvents(true);
  const draw = (x: number, y: number, width: number, height: number, radius = 0) => {
    const stroke = new View();
    stroke.setBounds({ x, y, width, height });
    stroke.setBackgroundColor(accent);
    if (radius) stroke.setBorderRadius(radius);
    layer.contentView.addChildView(stroke);
  };
  draw(0, 0, width, 2);
  draw(0, height - 2, width, 2);
  draw(0, 0, 2, height);
  draw(width - 2, 0, 2, height);
  const cx = Math.round((target.x + target.width / 2 - x) * scale) - left;
  const cy = Math.round((target.y + target.height / 2 - y) * scale) - top;
  draw(cx - 5, cy - 5, 10, 10, 5);
  layer.showInactive();
  return layer;
}
