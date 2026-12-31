import { useState } from 'react';
import type { AppInfo } from '@/api/client';
import { cn } from '@/lib/utils';

const colors = [
  'from-blue-600 to-indigo-800', 'from-teal-700 to-cyan-900',
  'from-fuchsia-700 to-purple-900', 'from-orange-700 to-rose-700',
  'from-sky-700 to-blue-800', 'from-violet-600 to-indigo-800',
];

export function AppIcon({ app }: { app: AppInfo }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const frame = 'size-12 shrink-0 rounded-[14px] ring-1 ring-inset ring-black/5 dark:ring-white/10';
  if (app.icon_url && app.icon_url !== failedUrl) {
    return (
      <img
        key={app.icon_url}
        src={app.icon_url}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setFailedUrl(app.icon_url)}
        className={cn(frame, 'bg-muted object-contain dark:bg-slate-200')}
      />
    );
  }
  const color = Array.from(app.appname).reduce((n, letter) => (n * 31 + letter.charCodeAt(0)) % colors.length, 0);
  const initial = Array.from(app.display_name.trim() || app.appname)[0];
  return (
    <span aria-hidden className={cn(frame, 'grid place-items-center bg-linear-to-br text-2xl font-bold text-white uppercase shadow-[inset_0_1px_1px_#ffffff55,0_3px_6px_-3px_#07163666]', colors[color])}>
      {initial}
    </span>
  );
}
