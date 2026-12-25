import React from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

export interface ToastMessage {
  id: number;
  kind: 'success' | 'error' | 'info';
  text: string;
}

export function ToastViewport({
  toasts,
  onDismiss
}: {
  toasts: ToastMessage[];
  onDismiss: (id: number) => void;
}) {
  if (!toasts.length) return null;

  return (
    <div className="fixed top-3 inset-x-3 z-[80] pt-safe flex flex-col items-center gap-2 pointer-events-none">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`pointer-events-auto animate-toast-in max-w-sm w-full px-3.5 py-2.5 rounded-2xl border backdrop-blur-xl shadow-xl flex items-center gap-2.5 text-xs font-medium ${
            t.kind === 'success'
              ? 'bg-zinc-900/95 border-emerald-500/35 text-emerald-200'
              : t.kind === 'error'
                ? 'bg-zinc-900/95 border-rose-500/40 text-rose-200'
                : 'bg-zinc-900/95 border-zinc-700/80 text-zinc-200'
          }`}
        >
          {t.kind === 'success' && <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />}
          {t.kind === 'error' && <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />}
          {t.kind === 'info' && <Info className="w-4 h-4 text-indigo-400 shrink-0" />}
          <span className="flex-1 min-w-0 break-words leading-snug">{t.text}</span>
          <button
            onClick={() => onDismiss(t.id)}
            className="p-1 rounded-lg text-zinc-400 hover:text-white shrink-0 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
