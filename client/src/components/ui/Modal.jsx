import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';

// The one dialog box used across the ERP. Kept deliberately plain so non-
// technical staff can read it at a glance:
//   • a clear title (and optional one-line subtitle / icon) on a white header,
//   • a big, labelled Close button - Esc and clicking outside also close it,
//   • a body that scrolls on its own while the header stays put,
//   • on a phone it fills the screen instead of floating as a small card.
// Props are unchanged (isOpen, onClose, title, children, size) - `subtitle` and
// `icon` are optional extras - so every existing dialog keeps working.
// Open dialogs, newest last - Esc closes only the one on top when a dialog
// opens another (e.g. a confirm over a form).
const openStack = [];

export default function Modal({ isOpen, onClose, title, subtitle, icon: Icon, children, size = 'md' }) {
  const titleId = useId();
  const panelRef = useRef(null);
  // Latest onClose without re-running the effect on every parent render.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return undefined;
    const me = {};
    openStack.push(me);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e) => {
      if (e.key === 'Escape' && openStack[openStack.length - 1] === me) closeRef.current?.();
    };
    window.addEventListener('keydown', onKey);
    // Move focus into the dialog so keyboard users land inside it - unless a
    // field inside already asked for focus (autoFocus).
    const t = setTimeout(() => {
      if (panelRef.current && !panelRef.current.contains(document.activeElement)) panelRef.current.focus();
    }, 0);
    return () => {
      const i = openStack.indexOf(me);
      if (i !== -1) openStack.splice(i, 1);
      document.body.style.overflow = openStack.length ? 'hidden' : prevOverflow;
      window.removeEventListener('keydown', onKey);
      clearTimeout(t);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const sizeClasses = {
    sm: 'sm:max-w-md',
    md: 'sm:max-w-lg',
    lg: 'sm:max-w-2xl',
    xl: 'sm:max-w-4xl',
    full: 'sm:max-w-6xl',
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
      <div className="fixed inset-0 bg-navy-900/50" onClick={onClose} aria-hidden="true" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`relative bg-white w-full ${sizeClasses[size] || sizeClasses.md} max-h-[100dvh] sm:max-h-[92vh] rounded-t-2xl sm:rounded-2xl shadow-2xl flex flex-col animate-scale-in overflow-hidden focus:outline-none`}
      >
        <div className="flex items-start gap-3 px-5 sm:px-6 py-4 border-b border-gray-200 bg-white">
          {Icon && (
            <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-navy-50 text-navy-700">
              <Icon size={18} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-lg sm:text-xl font-bold text-navy-900 leading-snug break-words">{title}</h2>
            {subtitle && <p className="mt-0.5 text-sm text-gray-500">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            title="Close (Esc)"
            className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2.5 py-1.5 text-sm font-medium text-gray-600 hover:bg-gray-100 hover:text-navy-800 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
          >
            <X size={16} /> <span className="hidden sm:inline">Close</span>
          </button>
        </div>
        <div className="px-5 sm:px-6 py-5 overflow-y-auto flex-1 text-[15px] text-gray-800">
          {children}
        </div>
      </div>
    </div>
  );
}
