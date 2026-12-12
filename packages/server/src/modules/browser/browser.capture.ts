import { AppError, ErrorCode } from '@aw/shared';
import { z } from 'zod';
import type { Tab } from './browser.tab.ts';

/** 隔离世界使用原生 DOM API；页面脚本无法覆写读取方法或拿到原始像素。 */
export async function isolatedWorld(tab: Tab) {
  const {
    frameTree: { frame },
  } = z
    .object({ frameTree: z.object({ frame: z.object({ id: z.string() }) }) })
    .parse(await tab.cdp('Page.getFrameTree'));
  return z
    .object({ executionContextId: z.number() })
    .parse(await tab.cdp('Page.createIsolatedWorld', { frameId: frame.id, worldName: 'aw-evidence' }))
    .executionContextId;
}

export async function isolatedValue(tab: Tab, contextId: number, expression: string) {
  const result = z
    .object({ result: z.object({ value: z.unknown() }) })
    .parse(await tab.cdp('Runtime.evaluate', { contextId, expression, returnByValue: true, awaitPromise: true }));
  return result.result.value;
}

// 屏蔽表单、其他源的嵌入页面及回显凭据的元素，不改变现场 DOM。
const masks = String.raw`(() => {
  const boxes = [];
  const field = 'input,textarea,select,[contenteditable],iframe,object,embed';
  const secret = /(?:password|passwd|pwd|密码|验证码|token|secret|authorization|cookie|session[_-]?id|api[_-]?key|client[_-]?cert|private[_-]?key|signature|bearer |basic |-----BEGIN|eyJ[\w-]+\.)/i;
  function cover(node){
    const {x,y,width,height}=node.getBoundingClientRect();
    if(width>0&&height>0&&x<innerWidth&&y<innerHeight&&x+width>0&&y+height>0)
      boxes.push([x-2,y-2,width+4,height+4]);
  }
  function collect(root){
    for(const item of root.querySelectorAll(field)) cover(item);
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT|NodeFilter.SHOW_TEXT);
    while(walker.nextNode()){
      const item=walker.currentNode;
      if(item.shadowRoot)collect(item.shadowRoot);
      if(item.nodeType===Node.TEXT_NODE && secret.test(item.textContent) && item.parentElement && !item.parentElement.matches('script,style')){
        cover(item.parentElement);
      }
    }
  }
  collect(document);
  return {width:innerWidth,height:innerHeight,boxes};
})()`;
const area = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
  boxes: z.array(z.array(z.number())),
});

export async function maskedScreenshot(tab: Tab) {
  const context = await isolatedWorld(tab);
  const before = area.parse(await isolatedValue(tab, context, masks));
  const { data } = z
    .object({ data: z.string() })
    .parse(await tab.cdp('Page.captureScreenshot', { format: 'png', fromSurface: true }));
  const after = area.parse(await isolatedValue(tab, context, masks));
  if (before.width !== after.width || before.height !== after.height)
    throw new AppError(ErrorCode.BrowserRefStale, 'The viewport changed');
  const image = await isolatedValue(
    tab,
    context,
    `(async()=>{
    const bytes=Uint8Array.from(atob("${data}"),c=>c.charCodeAt(0));
    const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
    const canvas=document.createElement('canvas');
    canvas.width=bitmap.width;canvas.height=bitmap.height;
    const context=canvas.getContext('2d');
    context.drawImage(bitmap,0,0);
    bitmap.close();
    context.scale(canvas.width/${before.width},canvas.height/${before.height});
    for(const rect of ${JSON.stringify([...before.boxes, ...after.boxes])})context.fillRect(...rect);
    return canvas.toDataURL('image/jpeg',0.88).split(',')[1];
  })()`,
  );
  if (typeof image !== 'string' || !image)
    throw new AppError(ErrorCode.BrowserReadFailed, 'Could not capture the viewport');
  return image;
}
