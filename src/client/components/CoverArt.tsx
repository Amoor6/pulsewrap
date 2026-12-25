import React, { useState } from 'react';
import { Music } from 'lucide-react';

const GRADIENTS = [
  'from-emerald-500 to-teal-700',
  'from-indigo-500 to-purple-700',
  'from-pink-500 to-rose-700',
  'from-amber-500 to-orange-700',
  'from-cyan-500 to-blue-700',
  'from-fuchsia-500 to-violet-800'
];

export function CoverArt({
  coverPath,
  title,
  className = 'w-12 h-12 rounded-xl'
}: {
  coverPath?: string | null;
  title: string;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);
  const hash = Array.from(title || 'M').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const grad = GRADIENTS[hash % GRADIENTS.length];

  if (coverPath && !failed) {
    return (
      <img
        src={`/api/covers/${coverPath}`}
        alt={title}
        onError={() => setFailed(true)}
        className={`${className} object-cover bg-zinc-900 shrink-0`}
        loading="lazy"
      />
    );
  }

  return (
    <div
      className={`${className} bg-gradient-to-br ${grad} flex items-center justify-center text-white/90 font-bold shrink-0 shadow-inner`}
    >
      <Music className="w-1/2 h-1/2 opacity-85" />
    </div>
  );
}
