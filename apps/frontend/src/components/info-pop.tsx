import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { MdInfoOutline } from 'react-icons/md';

export function InfoPop({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const esc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <span className="info-pop" ref={ref}>
      <button
        type="button"
        className="info-pop__button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <MdInfoOutline size={18} />
      </button>
      {open ? (
        <div className="info-pop__panel" id={id} role="dialog" aria-label={label}>
          {children}
        </div>
      ) : null}
    </span>
  );
}
