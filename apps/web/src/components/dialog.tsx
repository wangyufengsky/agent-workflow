import * as RadixDialog from '@radix-ui/react-dialog';
import type { ReactNode } from 'react';

type DialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  title: string;
  description?: string;
  wide?: boolean;
  children?: ReactNode;
  footer?: ReactNode;
};

/** Modal dialog; Radix traps and restores focus and closes on Escape (06 §8). */
export function Dialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  title,
  description,
  wide,
  children,
  footer,
}: DialogProps) {
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="scrim" />
        <RadixDialog.Content
          className="dialog"
          onCloseAutoFocus={onCloseAutoFocus}
          data-wide={wide || undefined}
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
