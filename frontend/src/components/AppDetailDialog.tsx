import { InstallationType } from './InstallationType';
import { ManualDownloadButton } from './ManualDownloadButton';
import { LocalizedDialogContent as DialogContent } from './LocalizedDialogContent';
import { t, useLocale, stepText } from '@/lib/i18n';
import React from 'react';
import type { AppInfo, AppOperation } from '../api/client';
import { availableVersionLabel, hasPackageDownload, installedVersionLabel } from '../api/client';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Package,
  Globe,
  Clock,
  Tag,
  Cpu,
  Network,
  ExternalLink,
  Circle,
  PackagePlus,
  RefreshCw,
  BellOff,
  Bell,
  Loader2,
  Trash2,
} from 'lucide-react';

interface AppDetailDialogProps {
  app: AppInfo | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInstall: (app: AppInfo) => void;
  onUpdate: (app: AppInfo) => void;
  upgradeAllowed?: boolean;
  onIgnoreUpdate?: (app: AppInfo) => void;
  onUnignoreUpdate?: (app: AppInfo) => void;
  onUninstall?: (app: AppInfo) => void;
  operation?: AppOperation;
}

const DetailRow: React.FC<{ icon: React.ElementType; label: string; children: React.ReactNode }> = ({ icon: Icon, label, children }) => (
  <div className="flex items-start gap-3 py-2.5">
    <Icon className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
    <div className="flex-1 min-w-0">
      <p className="text-xs text-muted-foreground mb-0.5">{label}</p>
      <div className="text-sm text-foreground">{children}</div>
    </div>
  </div>
);

const AppDetailDialog: React.FC<AppDetailDialogProps> = ({ app, open, onOpenChange, onInstall, onUpdate, upgradeAllowed = true, onIgnoreUpdate, onUnignoreUpdate, onUninstall, operation }) => {
  const locale = useLocale();
  const iconUrl = app?.icon_url;
  const [iconState, setIconState] = React.useState({ url: iconUrl, failed: false });
  if (iconState.url !== iconUrl) {
    setIconState({ url: iconUrl, failed: false });
  }

  if (!app) return null;

  const isInstalled = app.installed;
  const canUpdate = isInstalled && app.has_update;

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'running': return 'text-emerald-500 fill-emerald-500';
      case 'stopped': return 'text-amber-500 fill-amber-500';
      default: return 'text-muted-foreground/40';
    }
  };

  const getStatusText = (status: string) => {
    switch (status) {
      case 'running': return t('运行中');
      case 'stopped': return t('已停止');
      default: return status || t('未安装');
    }
  };

  const formatDate = (dateStr?: string) => {
    if (!dateStr) return '-';
    try {
      return new Date(dateStr).toLocaleString(locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return dateStr;
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-3">
            {iconUrl && !iconState.failed ? (
              <img
                key={iconUrl}
                src={iconUrl}
                alt={app.display_name}
                loading="lazy"
                decoding="async"
                onError={() => setIconState({ url: iconUrl, failed: true })}
                className="w-12 h-12 rounded-xl object-cover bg-background dark:bg-muted/60 dark:ring-1 dark:ring-border/50 shrink-0"
              />
            ) : (
              <div className="w-12 h-12 bg-muted/60 rounded-xl flex items-center justify-center text-muted-foreground shrink-0">
                <Package className="h-6 w-6 opacity-40" />
              </div>
            )}
            <div className="flex-1 min-w-0">
              <DialogTitle className="text-base">{app.display_name}</DialogTitle>
              <div className="flex items-center gap-2 mt-1">
                {isInstalled ? (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Circle className={`h-2 w-2 ${getStatusColor(app.status)}`} />
                    <span>{getStatusText(app.status)}</span>
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground/50">{t('未安装')}</span>
                )}
                {canUpdate && (
                  <Badge variant="secondary" className="bg-primary/10 text-primary border-0 font-medium px-1.5 h-5 text-[11px] rounded-full">
                    {t('有更新')}
                  </Badge>
                )}
                {app.update_ignored && (
                  <Badge variant="secondary" className="bg-muted text-muted-foreground border-0 font-medium px-1.5 h-5 text-[11px] rounded-full gap-0.5">
                    <BellOff className="h-2.5 w-2.5" />
                    {t('已忽略更新')}
                  </Badge>
                )}
              </div>
            </div>
          </div>
        </DialogHeader>

        <div className="min-h-0 overflow-y-auto [overflow-wrap:anywhere]">
          {app.description && (
            <>
              <DialogDescription className="mb-4 text-sm leading-relaxed">
                {app.description}
              </DialogDescription>
              <Separator />
            </>
          )}

          {(app.app_type === 'native' || app.app_type === 'docker') && (
            <DetailRow icon={Package} label={t('安装类型')}>
              <InstallationType appType={app.app_type} />
            </DetailRow>
          )}
          <DetailRow icon={Tag} label={t('版本')}>
            <div className="flex items-center gap-2 flex-wrap">
              <span>{isInstalled ? `v${installedVersionLabel(app)}` : `v${app.latest_version}`}</span>
              {canUpdate && (
                <>
                  <span className="text-muted-foreground">→</span>
                  <span className="text-primary font-medium">v{availableVersionLabel(app)}</span>
                </>
              )}
              {!isInstalled && (
                <span className="text-muted-foreground text-xs">{t('(最新)')}</span>
              )}
            </div>
          </DetailRow>

          {app.service_port ? (
            <DetailRow icon={Network} label={t('服务端口')}>
              {app.service_port}
            </DetailRow>
          ) : null}

          <DetailRow icon={Cpu} label={t('支持平台')}>
            {app.platform || '-'}
          </DetailRow>

          <DetailRow icon={Clock} label={t('最近更新')}>
            {formatDate(app.updated_at)}
          </DetailRow>

          {app.homepage && (
            <DetailRow icon={Globe} label={t('官网')}>
              <a
                href={app.homepage}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline inline-flex items-center gap-1 break-all"
              >
                {app.homepage.replace(/^https?:\/\//, '').replace(/\/$/, '')}
                <ExternalLink className="h-3 w-3 shrink-0" />
              </a>
            </DetailRow>
          )}

          {app.release_url && (
            <DetailRow icon={Tag} label={t('发布页')}>
              <a
                href={app.release_url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary hover:underline inline-flex items-center gap-1"
              >
                GitHub Release
                <ExternalLink className="h-3 w-3 shrink-0" />
              </a>
            </DetailRow>
          )}
        </div>

        <div className="flex flex-wrap justify-end gap-2 empty:hidden">
          {isInstalled && onUninstall && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => { onOpenChange(false); onUninstall(app); }}
              disabled={!!operation}
              aria-label={t('卸载 {name}', { name: app.display_name })}
              className="rounded-full px-4 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
            >
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
              {t('卸载')}
            </Button>
          )}
          {app.update_ignored && onUnignoreUpdate && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onUnignoreUpdate(app)}
              className="rounded-full px-4 text-muted-foreground"
            >
              <Bell className="mr-1.5 h-3.5 w-3.5" />
              {t('取消忽略')}
            </Button>
          )}
          {!operation && canUpdate && onIgnoreUpdate && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onIgnoreUpdate(app)}
              className="rounded-full px-4"
            >
              <BellOff data-icon="inline-start" aria-hidden />
              {t('忽略更新')}
            </Button>
          )}
        </div>
        <Separator className="has-[+div:empty]:hidden" />
        <div className="flex flex-wrap items-center justify-end gap-2 empty:hidden">
          {hasPackageDownload(app) && <ManualDownloadButton appname={app.appname} className="flex-1" />}
          {operation ? (
            <Button size="sm" disabled className="rounded-full px-4">
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              {stepText(operation.step)}
            </Button>
          ) : !isInstalled ? (
            <Button
              size="sm"
              onClick={() => { onOpenChange(false); onInstall(app); }}
              className="flex-1 rounded-full"
            >
              <PackagePlus data-icon="inline-start" aria-hidden />
              {t('安装')}
            </Button>
          ) : canUpdate ? (
            <Button
              size="sm"
              disabled={!upgradeAllowed}
              title={upgradeAllowed ? undefined : t('当前 fnOS 版本的更新通道会删除应用数据，请在系统应用中心手动安装 fpk')}
              onClick={() => { onOpenChange(false); onUpdate(app); }}
              className="flex-1 rounded-full"
            >
              <RefreshCw data-icon="inline-start" aria-hidden />
              {upgradeAllowed ? t('更新') : t('需手动更新')}
            </Button>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default AppDetailDialog;
