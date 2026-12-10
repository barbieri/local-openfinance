import { type ReactNode, useEffectEvent, useId, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { MdClose } from 'react-icons/md';

type DialogProps = {
  readonly open: boolean;
  readonly title: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
  readonly size?: 'md' | 'lg' | 'xl' | 'wide';
  readonly preventClose?: boolean;
};

const sizeClass = {
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  wide: 'max-sm:fixed max-sm:inset-0 max-sm:m-0 max-sm:h-full max-sm:w-full max-sm:max-w-none max-sm:rounded-none sm:w-[75vw] sm:min-w-0 sm:max-w-[75vw]',
} as const;

export function Dialog({
  open,
  title,
  onClose,
  children,
  footer,
  size = 'md',
  preventClose = false,
}: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const onCloseEvent = useEffectEvent(onClose);
  const onCancelEvent = useEffectEvent((event: Event) => {
    if (preventClose) {
      event.preventDefault();
    }
  });

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) {
      return;
    }

    if (!dialog.open) {
      dialog.showModal();
    }

    const handleClose = (): void => {
      if (!dialog.open) {
        onCloseEvent();
      }
    };
    const handleCancel = (event: Event): void => {
      onCancelEvent(event);
    };
    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('cancel', handleCancel);

    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('cancel', handleCancel);
      dialog.close();
    };
  }, [open]);

  if (!open) {
    return null;
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className={`fixed inset-0 z-50 m-auto open:flex w-full flex-col overflow-hidden border border-border bg-background p-0 shadow-xl backdrop:bg-black/40 ${sizeClass[size]} max-sm:h-full max-sm:max-h-none rounded-lg`}
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border bg-background px-4 py-3">
        <h1 id={titleId} className="text-base font-semibold tabular-nums">
          {title}
        </h1>
        <button
          type="button"
          className="rounded p-1 text-muted-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          onClick={onClose}
          disabled={preventClose}
          aria-label="Close"
        >
          <MdClose className="size-5" />
        </button>
      </div>
      <div className="max-h-[75vh] min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-background px-4 py-3 max-sm:max-h-none">
        {children}
      </div>
      {footer && (
        <div className="flex w-full shrink-0 justify-end gap-2 border-t border-border bg-background px-4 py-3">
          {footer}
        </div>
      )}
    </dialog>,
    document.body,
  );
}
