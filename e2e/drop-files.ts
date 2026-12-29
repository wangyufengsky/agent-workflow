import type { Locator, Page } from '@playwright/test';
export async function drop(page: Page, input: Locator, files: string[]) {
  const client = await page.context().newCDPSession(page);
  try {
    const box = await input.boundingBox();
    if (!box) throw new Error('Missing draft field');
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await client.send('Input.dispatchDragEvent', {
        type,
        ...point,
        data: { items: [], files, dragOperationsMask: 1 },
      });
    }
  } finally {
    await client.detach();
  }
}
