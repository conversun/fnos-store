import { useState } from 'react';
import type { AppInfo } from '@/api/client';
import { cn } from '@/lib/utils';

const colors = [
  'from-blue-500 to-indigo-600', 'from-teal-500 to-cyan-700',
  'from-fuchsia-500 to-purple-700', 'from-orange-400 to-rose-600',
  'from-sky-500 to-blue-700', 'from-violet-500 to-indigo-700',
];

export function AppIcon({ app }: { app: AppInfo }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const frame = 'size-12 shrink-0 rounded-xl ring-1 ring-inset ring-black/5 dark:ring-white/10';
  if (app.icon_url && app.icon_url !== failedUrl) {
    return (
      <img
        key={app.icon_url}
        src={app.icon_url}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setFailedUrl(app.icon_url)}
        className={cn(frame, 'bg-muted object-contain')}
      />
    );
  }
  const color = Array.from(app.appname).reduce((n, letter) => (n * 31 + letter.charCodeAt(0)) % colors.length, 0);
  const initial = Array.from(app.display_name.trim() || app.appname)[0];
  return (
    <span aria-hidden className={cn(frame, 'grid place-items-center bg-linear-to-br text-2xl font-semibold text-white uppercase', colors[color])}>
      {initial}
    </span>
  );
}
