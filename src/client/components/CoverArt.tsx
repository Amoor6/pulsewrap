import React, { useEffect, useState } from 'react';
import { Music } from 'lucide-react';
import { cacheCoverBlob, getCachedCoverUrl, getSyncCachedCoverUrl } from '../offlineDb';
import { apiUrl } from '../serverConnection';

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
  const [blobUrl, setBlobUrl] = useState<string | null>(() => getSyncCachedCoverUrl(coverPath));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);

    if (!coverPath) {
      setBlobUrl(null);
      return;
    }

    const syncHit = getSyncCachedCoverUrl(coverPath);
    if (syncHit) {
      setBlobUrl(syncHit);
      return;
    }

    setBlobUrl(null);
    void (async () => {
      const cached = await getCachedCoverUrl(coverPath);
      if (cancelled) return;
      if (cached) {
        setBlobUrl(cached);
        setFailed(false);
        return;
      }
      if (navigator.onLine) {
        const fetched = await cacheCoverBlob(coverPath);
        if (!cancelled && fetched) {
          setBlobUrl(fetched);
          setFailed(false);
        }
      }
    })();

    const onOnline = () => {
      if (cancelled || !coverPath) return;
      void cacheCoverBlob(coverPath).then((url) => {
        if (!cancelled && url) {
          setBlobUrl(url);
          setFailed(false);
        }
      });
    };
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
    };
  }, [coverPath]);

  const hash = Array.from(title || 'M').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const grad = GRADIENTS[hash % GRADIENTS.length];
  const imgSrc = blobUrl || (coverPath ? apiUrl(`/api/covers/${coverPath}`) : null);

  if (imgSrc && !failed) {
    return (
      <img
        src={imgSrc}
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
