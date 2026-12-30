import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { X } from 'lucide-react';

type Variant = 'primary' | 'ghost' | 'danger' | 'subtle';

export function Button({ variant = 'subtle', className = '', children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  const v =
    variant === 'primary'
      ? 'bg-ghost1 text-on1 hover:brightness-110 font-semibold'
      : variant === 'danger'
        ? 'bg-behind/12 text-behind border border-behind/40 hover:bg-behind/25'
        : variant === 'ghost'
          ? 'text-ink hover:bg-tint'
          : 'bg-panel2 border border-line text-ink hover:border-muted/60';
  return (
    <button
      {...rest}
      className={`inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-3 text-sm transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ${v} ${className}`}
    >
      {children}
    </button>
  );
}

export function Micro({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`micro ${className}`}>{children}</div>;
}

export function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="border-b border-line px-4 py-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="head text-xl leading-none tracking-wide">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="mb-3 block">
      <span className="micro mb-1 block">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </div>
  );
}

export const inputCls = 'min-h-11 w-full rounded-md border border-line bg-bg px-3 text-sm text-ink transition focus:border-ghost1 focus:outline-none';

export function Segmented<T extends string>({ value, options, onChange, ariaLabel }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; ariaLabel: string }) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="flex rounded-md border border-line bg-bg p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`min-h-10 flex-1 rounded px-2 text-xs font-medium transition ${value === o.value ? 'bg-ghost1/15 text-ink shadow-[inset_0_0_0_1px_var(--color-ghost1)]' : 'text-muted hover:text-ink'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ value, tabs, onChange }: { value: T; tabs: { value: T; label: string; badge?: ReactNode }[]; onChange: (v: T) => void }) {
  return (
    <div role="tablist" className="flex shrink-0 border-b border-line">
      {tabs.map((t) => (
        <button
          key={t.value}
          role="tab"
          aria-selected={value === t.value}
          onClick={() => onChange(t.value)}
          className={`head relative min-h-12 flex-1 text-lg !leading-none tracking-wide transition ${value === t.value ? 'bg-ghost1/8 text-ink' : 'text-muted hover:text-ink'}`}
        >
          {t.label}
          {t.badge}
          {value === t.value && <span className="absolute inset-x-0 bottom-0 h-[3px] bg-ghost1" />}
        </button>
      ))}
    </div>
  );
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    // The dialog opened last closes first.
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const open = document.querySelectorAll('[role=dialog]');
      if (open[open.length - 1] !== ref.current) return;
      e.preventDefault();
      close.current();
    };
    window.addEventListener('keydown', k);
    ref.current?.focus();
    return () => window.removeEventListener('keydown', k);
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 sm:items-center" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={`modal-body rise max-h-[90dvh] w-full min-w-0 max-w-[100vw] overflow-y-auto overflow-x-hidden rounded-t-xl border border-line bg-panel focus:outline-none sm:rounded-xl ${wide ? 'sm:max-w-3xl' : 'sm:max-w-lg'}`}
      >
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line bg-panel px-4 py-2">
          <h2 className="head text-2xl tracking-wide">{title}</h2>
          <Button variant="ghost" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </Button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

export function ConfidenceBadge({ level, label = 'est.' }: { level: 'high' | 'medium' | 'low'; label?: string }) {
  const c = level === 'high' ? 'text-ahead border-ahead/40' : level === 'medium' ? 'text-ghost2 border-ghost2/40' : 'text-behind border-behind/40';
  return <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${c}`}>{label} · {level}</span>;
}
