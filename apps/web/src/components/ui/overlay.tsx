import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";

/** Accessible modal (native <dialog>: focus trap, Esc to close) and a toast stack (P6.1). */
export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal?.();
    if (!open && d.open) d.close?.();
  }, [open]);
  if (!open) return null;
  return (
    <dialog
      ref={ref}
      open={
        typeof HTMLDialogElement === "undefined" || !("showModal" in HTMLDialogElement.prototype) ? true : undefined
      }
      onClose={onClose}
      aria-labelledby="modal-title"
      className="glass fixed inset-0 m-auto w-full max-w-xl animate-fade-up rounded-2xl p-0 text-slate-100 backdrop:bg-[rgb(3_4_12_/_0.7)] backdrop:backdrop-blur-sm"
    >
      <div className="p-5">
        <h2 id="modal-title" className="text-gradient mb-4 text-xl font-bold">
          {title}
        </h2>
        {children}
      </div>
      {footer && <div className="flex justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
    </dialog>
  );
}

type ToastTone = "info" | "good" | "bad";
interface Toast {
  id: number;
  tone: ToastTone;
  text: string;
}
const ToastCtx = createContext<(text: string, tone?: ToastTone) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone: ToastTone = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, tone, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 6_000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-96 flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            role="status"
            className={`glass pointer-events-auto animate-fade-up rounded-xl border-l-4 px-4 py-3 text-sm ${t.tone === "good" ? "border-l-good shadow-[0_0_24px_rgb(52_245_164_/_0.25)]" : t.tone === "bad" ? "border-l-bad shadow-[0_0_24px_rgb(251_113_133_/_0.25)]" : "border-l-accent"}`}
          >
            {t.text}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);
