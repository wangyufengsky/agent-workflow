/** Minimal image surface needed to decide whether the browser can print it. */
export type PrintImage = Pick<
  HTMLImageElement,
  'complete' | 'naturalWidth' | 'decode' | 'addEventListener' | 'removeEventListener'
>;

/** Waits until every template image has loaded and decoded; a missing or corrupt asset must fail explicitly. */
export async function waitForPrintImages(images: readonly PrintImage[]): Promise<void> {
  await Promise.all(
    images.map(async (image) => {
      if (!image.complete) {
        await new Promise<void>((resolve, reject) => {
          const loaded = () => {
            image.removeEventListener('load', loaded);
            image.removeEventListener('error', failed);
            resolve();
          };
          const failed = () => {
            image.removeEventListener('load', loaded);
            image.removeEventListener('error', failed);
            reject(new Error('PPT template image failed to load'));
          };
          image.addEventListener('load', loaded, { once: true });
          image.addEventListener('error', failed, { once: true });
        });
      }
      if (image.naturalWidth === 0) throw new Error('PPT template image failed to load');
      await image.decode();
    }),
  );
}
