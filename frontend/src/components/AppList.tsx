import { t, useLocale } from '@/lib/i18n';
import React from 'react';
import type { AppInfo, AppOperation } from '../api/client';
import AppCard from './AppCard';
import { PackageSearch } from 'lucide-react';
import { Button } from './ui/button';

interface AppListProps {
  apps: AppInfo[];
  emptyMessage: string;
  onReset?: () => void;
  onInstall: (app: AppInfo) => void;
  onUpdate: (app: AppInfo) => void;
  onUninstall: (app: AppInfo) => void;
  onCleanup: (app: AppInfo) => void;
  onDetail: (app: AppInfo, trigger: HTMLButtonElement) => void;
  onCancelOp?: (app: AppInfo) => void;
  appOperations?: Map<string, AppOperation>;
  /** false when this fnOS build cannot update apps without destroying them. */
  upgradeAllowed?: boolean;
}

const AppList: React.FC<AppListProps> = ({ apps, emptyMessage, onReset, appOperations, ...actions }) => {
  useLocale();
  if (apps.length === 0) {
    return (
      <div className="flex min-h-72 flex-col items-center justify-center gap-5 text-center">
        <span className="grid size-20 place-items-center rounded-3xl bg-card text-primary shadow-sm ring-1 ring-border"><PackageSearch className="size-10" strokeWidth={1.7} /></span>
        <p role="status" className="max-w-full text-base font-semibold [overflow-wrap:anywhere]">{emptyMessage}</p>
        {onReset && <Button onClick={onReset} className="store-action h-10 rounded-xl px-5">{t('清除筛选')}</Button>}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3 sm:gap-4 xl:gap-5">
      {apps.map((app) => (
        <AppCard
          key={app.appname}
          app={app}
          operation={appOperations?.get(app.appname)}
          {...actions}
        />
      ))}
    </div>
  );
};

export default AppList;
