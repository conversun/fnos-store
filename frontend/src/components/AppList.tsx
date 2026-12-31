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
      <div className="flex min-h-64 flex-col items-center justify-center gap-4 text-muted-foreground">
        <PackageSearch className="size-10 opacity-60" />
        <p role="status" className="max-w-full text-center text-sm [overflow-wrap:anywhere]">{emptyMessage}</p>
        {onReset && <Button onClick={onReset} variant="outline" className="rounded-full text-primary">{t('清除筛选')}</Button>}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3 lg:gap-4">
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
