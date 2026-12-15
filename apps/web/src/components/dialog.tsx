import * as RadixDialog from '@radix-ui/react-dialog';
import { type ReactNode, useRef } from 'react';

type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  /** 长表单的操作行始终可见，切换对话框时可沿用第一步的入口。 */
  scrollBody?: boolean;
  returnFocus?: HTMLElement | null | undefined;
};

/** Modal dialog; Radix traps and restores focus and closes on Escape (06 §8). */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  scrollBody,
  returnFocus,
}: DialogProps) {
  const trigger = useRef<HTMLElement | null>(null);
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="scrim" />
        <RadixDialog.Content
          className="dialog"
          data-scroll-body={scrollBody || undefined}
          onOpenAutoFocus={() => {
            const active = document.activeElement;
            trigger.current =
              returnFocus ?? (active instanceof HTMLElement && active !== document.body ? active : null);
          }}
          onCloseAutoFocus={(event) => {
            const origin = trigger.current;
            if ((scrollBody || returnFocus) && origin?.isConnected && !origin.closest('[inert],[aria-hidden="true"]')) {
              event.preventDefault();
              origin.focus({ preventScroll: true });
            }
          }}
          aria-describedby={description === undefined ? undefined : 'dialog-desc'}
        >
          <div className="dialog-body">
            <RadixDialog.Title>{title}</RadixDialog.Title>
            {description !== undefined && (
              <RadixDialog.Description id="dialog-desc">{description}</RadixDialog.Description>
            )}
            {children}
          </div>
          {footer !== undefined && <div className="dialog-foot">{footer}</div>}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
