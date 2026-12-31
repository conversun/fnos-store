import { InstallationType } from './InstallationType';
import { ManualDownloadButton } from './ManualDownloadButton';
import { t, useLocale, stepText, localizeMessage } from '@/lib/i18n';
import React from 'react';
import type { AppInfo, AppOperation } from '../api/client';
import { availableVersionLabel, hasPackageDownload, installedVersionLabel } from '../api/client';
import { Card } from "@/components/ui/card";
import { AppIcon } from './AppIcon';
import { Button } from "@/components/ui/button";
import { Progress } from './TransferProgress';
import { cn, formatSpeed, formatProgress, formatCount } from "@/lib/utils";
import { Download, Circle, ArrowRight, X, BellOff, Trash2, Eraser, ExternalLink, Plus, RefreshCw } from 'lucide-react';

interface AppCardProps {
  app: AppInfo;
  operation?: AppOperation;
  onInstall: (app: AppInfo) => void;
  onUpdate: (app: AppInfo) => void;
  /** false when this fnOS build cannot update apps without destroying them. */
  upgradeAllowed?: boolean;
  onUninstall?: (app: AppInfo) => void;
  /** Offered for half-registered apps (#312): removes on-disk residue the daemon no longer knows. */
  onCleanup?: (app: AppInfo) => void;
  onDetail: (app: AppInfo, trigger: HTMLButtonElement) => void;
  onCancelOp?: (app: AppInfo) => void;
}

const AppCard: React.FC<AppCardProps> = ({ app, operation, onInstall, onUpdate, onUninstall, onCleanup, onDetail, onCancelOp, upgradeAllowed = true }) => {
  useLocale();
  const isInstalled = app.installed && !app.link_only;
  const canUpdate = isInstalled && app.has_update;
  const version = isInstalled ? installedVersionLabel(app) : app.latest_version;
  const nextVersion = canUpdate && availableVersionLabel(app);
  const source = app.source_url && /^https?:\/\//i.test(app.source_url) ? app.source_url : undefined;

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'running': return 'text-success fill-success';
      case 'stopped': return 'text-warning fill-warning';
      case 'installing': return 'text-primary animate-pulse';
      case 'uninstalling': return 'text-destructive animate-pulse';
      case 'updating': return 'text-primary animate-pulse';
      default: return 'text-muted-foreground';
    }
  };

  const getStatusText = (status: string) => {
    switch (status) {
      case 'running': return t('运行中');
      case 'stopped': return t('已停止');
      case 'installing': return t('安装中');
      case 'uninstalling': return t('卸载中');
      case 'updating': return t('更新中');
      default: return status || t('未知');
    }
  };

  return (
    <Card className={cn(
      'store-card relative flex min-w-0 flex-col gap-3 overflow-hidden rounded-[20px] p-4 sm:p-[18px]',
      operation && 'border-primary',
    )}>
      <div className="flex items-center gap-3">
        <AppIcon app={app} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[17px] leading-6 font-bold tracking-tight" title={app.display_name}>
            {app.link_only ? app.display_name : (
              <button
                className="block w-full truncate text-left after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-2xl focus-visible:after:inset-ring-2 focus-visible:after:inset-ring-ring"
                onClick={event => onDetail(app, event.currentTarget)}
                aria-haspopup="dialog"
              >
                {app.display_name}
              </button>
            )}
          </h3>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[13px] leading-5 font-medium text-muted-foreground tabular-nums empty:hidden">
            {version && <span className="truncate" title={version}>v{version}</span>}
            {nextVersion && (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                {version && <ArrowRight aria-hidden className="size-3 shrink-0" />}
                <span className="truncate text-primary" title={nextVersion}>v{nextVersion}</span>
              </span>
            )}
            {app.update_ignored && !app.link_only && (
              <span className="inline-flex items-center gap-1"><BellOff className="size-3" />{t('已忽略')}</span>
            )}
          </div>
        </div>
        {isInstalled && !operation && (
          <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold',
            app.status === 'running' ? 'bg-success/10 text-success' : app.status === 'stopped' ? 'bg-warning/10 text-warning' : 'bg-muted')}>
            <Circle className={`size-2 ${getStatusColor(app.status)}`} />{getStatusText(app.status)}
          </span>
        )}
      </div>

      {app.description && (
        <p className="line-clamp-2 text-sm leading-[1.55] text-muted-foreground [overflow-wrap:anywhere]">
          {app.description}
        </p>
      )}

      {operation && !app.link_only && (
        <div role="status" className="space-y-1 rounded-xl bg-muted p-3">
          <Progress value={operation.progress} aria-label={stepText(operation.step)} className="h-2 w-full bg-secondary" />

          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs text-muted-foreground min-w-0">
              <span className="shrink-0">{stepText(operation.step)}</span>
              {(operation.step === 'downloading' || operation.step === 'pulling') && operation.speed != null && operation.speed > 0 ? (
                <>
                  <span className="shrink-0">{formatSpeed(operation.speed)}</span>
                  {operation.downloaded != null && operation.total != null && operation.total > 0 ? (
                    <span className="truncate">{formatProgress(operation.downloaded, operation.total)}</span>
                  ) : (
                    <span>{Math.round(operation.progress)}%</span>
                  )}
                </>
              ) : (
                <span>{Math.round(operation.progress)}%</span>
              )}
            </div>

            {(operation.step === 'downloading' || operation.step === 'pulling') && operation.cancel && (
              <button
                onClick={() => onCancelOp?.(app)}
                aria-label={t('取消')}
                className="relative shrink-0 p-2 rounded-full text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
                title={t('取消')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          {operation.mirror && <p className="truncate text-xs text-muted-foreground">{localizeMessage(operation.mirror)}</p>}
        </div>
      )}
      <div className="mt-auto flex flex-wrap items-center gap-1 text-xs text-muted-foreground empty:hidden">
        {!app.link_only && <InstallationType appType={app.app_type} />}
        {app.third_party && (source && !app.link_only ? (
          <a href={source} target="_blank" rel="noopener noreferrer" title={t('查看来源')}
            className="relative inline-flex min-h-7 items-center gap-1 rounded-lg bg-source/10 px-2 font-semibold text-source hover:underline">
            {t('第三方')}<ExternalLink className="size-3" />
          </a>
        ) : <span className="rounded-lg bg-source/10 px-2 py-1.5 font-semibold text-source">{t('第三方')}</span>)}
        {app.download_count != null && app.download_count > 0 && (
          <span className="inline-flex items-center gap-1 pl-0.5 font-medium tabular-nums" title={t('下载量')}>
            <Download className="size-3.5" />{formatCount(app.download_count)}
          </span>
        )}
        {app.link_only ? (
          source && (
            <a href={source} target="_blank" rel="noopener noreferrer"
              className="ml-auto inline-flex min-h-9 items-center gap-1.5 text-sm font-semibold text-primary after:absolute after:inset-0 hover:underline">
              {t('查看来源')}<ExternalLink className="size-4" />
            </a>
          )
        ) : (
          <div className="relative ml-auto flex flex-wrap items-center justify-end gap-1 empty:hidden">
            {canUpdate && !upgradeAllowed && hasPackageDownload(app) && (
              <ManualDownloadButton appname={app.appname} prominent className="rounded-xl" />
            )}
            {!operation && app.half_registered && onCleanup && (
              <Button size="icon" variant="ghost" onClick={() => onCleanup(app)}
                aria-label={t('清理残留 {name}', { name: app.display_name })}
                title={t('清理残留（应用中心已丢失注册，卸载会失败时使用）')}
                className="size-8 rounded-full hover:bg-destructive/10 hover:text-destructive">
                <Eraser />
              </Button>
            )}
            {!operation && isInstalled && onUninstall && (
              <Button size="icon" variant="ghost" onClick={() => onUninstall(app)}
                aria-label={t('卸载 {name}', { name: app.display_name })} title={t('卸载')}
                className="size-8 rounded-full hover:bg-destructive/10 hover:text-destructive">
                <Trash2 />
              </Button>
            )}
            {!operation && (!isInstalled || canUpdate) && (
              <Button
                size="sm"
                className="store-action h-9 min-w-[72px] gap-1 rounded-xl px-3 text-sm font-semibold disabled:pointer-events-auto disabled:cursor-not-allowed"
                onClick={() => canUpdate ? onUpdate(app) : onInstall(app)}
                disabled={canUpdate && !upgradeAllowed}
                title={canUpdate && !upgradeAllowed ? t('当前 fnOS 版本的更新通道会删除应用数据，请在系统应用中心手动安装 fpk') : undefined}
              >
                {canUpdate ? <RefreshCw aria-hidden /> : <Plus aria-hidden />}
                {canUpdate ? upgradeAllowed ? t('更新') : t('需手动更新') : t('安装')}
              </Button>
            )}
          </div>
        )}
      </div>
    </Card>
  );
};

export default AppCard;
