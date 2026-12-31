import { InstallationType } from './InstallationType';
import { ManualDownloadButton } from './ManualDownloadButton';
import { t, useLocale, stepText } from '@/lib/i18n';
import React from 'react';
import type { AppInfo, AppOperation } from '../api/client';
import { availableVersionLabel, hasPackageDownload, installedVersionLabel } from '../api/client';
import { Card } from "@/components/ui/card";
import { AppIcon } from './AppIcon';
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { cn, formatSpeed, formatProgress, formatCount } from "@/lib/utils";
import { Download, Circle, ArrowRight, X, BellOff, Trash2, Eraser, ExternalLink } from 'lucide-react';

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
      case 'running': return 'text-emerald-500 fill-emerald-500';
      case 'stopped': return 'text-amber-500 fill-amber-500';
      case 'installing': return 'text-primary animate-pulse';
      case 'uninstalling': return 'text-destructive animate-pulse';
      case 'updating': return 'text-primary animate-pulse';
      default: return 'text-muted-foreground/40';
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
      'relative flex min-w-0 flex-col gap-2.5 overflow-hidden rounded-2xl border-border/80 p-4 pb-2.5 shadow-xs transition-[border-color,box-shadow] hover:border-primary/30 hover:shadow-sm',
      operation && 'border-primary/50',
    )}>
      <div className="flex items-center gap-3">
        <AppIcon app={app} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[15px] leading-6 font-semibold" title={app.display_name}>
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
          <div className="flex flex-wrap items-center gap-x-1 text-xs leading-5 text-muted-foreground empty:hidden">
            {version && <span className="truncate" title={version}>v{version}</span>}
            {nextVersion && (
              <>
                {version && <ArrowRight className="size-3" />}
                <span className="truncate text-primary" title={nextVersion}>v{nextVersion}</span>
              </>
            )}
            <InstallationType appType={app.app_type} />
            {app.link_only && <span>{t('第三方')}</span>}
            {app.update_ignored && !app.link_only && (
              <span className="inline-flex items-center gap-1"><BellOff className="size-3" />{t('已忽略')}</span>
            )}
          </div>
        </div>
        {!app.link_only && !operation && (!isInstalled || canUpdate) && (
          <Button
            size="sm"
            variant={canUpdate ? 'default' : 'secondary'}
            className={cn('relative h-9 min-w-16 rounded-full px-3.5 text-[13px] font-semibold shadow-none disabled:pointer-events-auto disabled:cursor-not-allowed md:h-8',
              !canUpdate && 'bg-primary/10 text-primary hover:bg-primary/20')}
            onClick={() => canUpdate ? onUpdate(app) : onInstall(app)}
            disabled={canUpdate && !upgradeAllowed}
            title={canUpdate && !upgradeAllowed ? t('当前 fnOS 版本的更新通道会删除应用数据，请在系统应用中心手动安装 fpk') : undefined}
          >
            {canUpdate ? upgradeAllowed ? t('更新') : t('需手动更新') : t('安装')}
          </Button>
        )}
        {isInstalled && !canUpdate && !operation && (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Circle className={`size-2 ${getStatusColor(app.status)}`} />{getStatusText(app.status)}
          </span>
        )}
      </div>

      {app.description && (
        <p className="line-clamp-2 text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {app.description}
        </p>
      )}

      {operation && !app.link_only && (
        <div className="pt-2 border-t border-border/20 space-y-2">
          <Progress value={operation.progress} className="w-full h-1.5" />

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
        </div>
      )}
      <div className="mt-auto flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground empty:hidden">
        {app.link_only ? (
          source && (
            <a href={source} target="_blank" rel="noopener noreferrer"
              className="ml-auto inline-flex min-h-9 items-center gap-1.5 font-medium text-primary after:absolute after:inset-0 hover:underline md:min-h-8">
              {t('查看来源')}<ExternalLink className="size-3.5" />
            </a>
          )
        ) : (
          <>
            {app.third_party && (source ? (
              <a href={source} target="_blank" rel="noopener noreferrer" title={t('查看来源')}
                className="relative inline-flex min-h-8 items-center gap-1 font-medium hover:text-primary hover:underline">
                {t('第三方')}<ExternalLink className="size-3" />
              </a>
            ) : <span>{t('第三方')}</span>)}
            {canUpdate && !operation && (
              <span className="inline-flex items-center gap-1.5">
                <Circle className={`size-2 ${getStatusColor(app.status)}`} />{getStatusText(app.status)}
              </span>
            )}
            {app.download_count != null && app.download_count > 0 && (
              <span className="inline-flex items-center gap-1 tabular-nums" title={t('下载量')}>
                <Download className="size-3" />{formatCount(app.download_count)}
              </span>
            )}
            <div className="relative -mr-2 ml-auto flex flex-wrap items-center empty:hidden">
              {hasPackageDownload(app) && <ManualDownloadButton appname={app.appname} className="h-9 gap-1 px-1.5 md:h-8" />}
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
            </div>
          </>
        )}
      </div>
    </Card>
  );
};

export default AppCard;
