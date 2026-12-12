/** 原生弹出层关闭后仍挂在页面中，不应占用后续 Esc。 */
export function isOverlayOpen() {
  return (
    document.querySelector('[role="dialog"]:not([popover]), [role="alertdialog"]:not([popover]), :popover-open') !==
    null
  );
}
