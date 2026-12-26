import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ListMusic, ListPlus } from 'lucide-react';

export function SongRow({ children, className, onPlay, onQueue, onPlaylist, onMenu }: {
  children: ReactNode;
  className: string;
  onPlay: () => void;
  onQueue: () => void;
  onPlaylist: () => void;
  onMenu: () => void;
}) {
  const pointer = useRef<{ id: number; x: number; y: number; axis?: 'horizontal' | 'vertical' } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClick = useRef(false);
  const [offset, setOffset] = useState(0);

  const clearHold = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => clearHold, []);

  const reset = () => {
    clearHold();
    pointer.current = null;
    setOffset(0);
  };

  return (
    <div className="relative overflow-hidden rounded-2xl min-w-0">
      {offset !== 0 && (
        <div
          aria-hidden="true"
          className={`absolute inset-0 flex items-center px-3 text-white ${offset > 0
            ? 'bg-emerald-700 justify-start'
            : 'bg-indigo-700 justify-end'}`}
        >
          {offset > 0 ? <ListMusic className="w-5 h-5" /> : <ListPlus className="w-5 h-5" />}
        </div>
      )}
      <div
        className={`${className} touch-pan-y select-none ${offset !== 0 ? 'relative bg-zinc-900' : ''}`}
        style={offset ? { transform: `translateX(${offset}px)`, transition: 'none' } : undefined}
        onClick={(event) => {
          if (suppressClick.current && event.detail > 0) {
            suppressClick.current = false;
            return;
          }
          onPlay();
        }}
        onContextMenu={(event) => {
          if ((event.target as Element).closest('button, a, input, select')) return;
          event.preventDefault();
          if (!suppressClick.current) {
            suppressClick.current = true;
            reset();
            onMenu();
          }
        }}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return;
          suppressClick.current = false;
          if ((event.target as Element).closest('button, a, input, select')) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
          timer.current = setTimeout(() => {
            suppressClick.current = true;
            reset();
            onMenu();
          }, 450);
        }}
        onPointerMove={(event) => {
          const start = pointer.current;
          if (start?.id !== event.pointerId) return;
          const dx = event.clientX - start.x;
          const dy = event.clientY - start.y;
          if (!start.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= 8) {
            clearHold();
            suppressClick.current = true;
            start.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'horizontal' : 'vertical';
          }
          if (start.axis === 'horizontal') {
            setOffset(Math.max(-80, Math.min(80, dx)));
          }
        }}
        onPointerUp={(event) => {
          const start = pointer.current;
          if (start?.id !== event.pointerId) return;
          const distance = event.clientX - start.x;
          reset();
          if (start.axis === 'horizontal' && Math.abs(distance) >= 55) {
            if (distance > 0) onQueue();
            else onPlaylist();
          }
        }}
        onPointerCancel={reset}
        onLostPointerCapture={reset}
      >
        {children}
      </div>
    </div>
  );
}
