import { AppIcon } from './AppIcon';
import { focusDialog } from '@/lib/dialogFocus';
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
  trigger?: HTMLButtonElement;
  onInstall: (app: AppInfo) => void;
  onUpdate: (app: AppInfo) => void;
  upgradeAllowed?: boolean;
  onIgnoreUpdate?: (app: AppInfo) => void;
  onUnignoreUpdate?: (app: AppInfo) => void;
  onUninstall?: (app: AppInfo) => void;
  operation?: AppOperation;
}

const DetailRow: React.FC<{ icon: React.ElementType; label: string; children: React.ReactNode }> = ({ icon: Icon, label, children }) => (
  <div className="flex items-start gap-2 py-2.5">
    <Icon className="h-4 w-4 mt-0.5 text-muted-foreground shrink-0" />
    <p className="w-24 shrink-0 text-[13px] leading-5 font-medium text-muted-foreground">{label}</p>
    <div className="min-w-0 flex-1 text-sm font-medium text-foreground">{children}</div>
  </div>
);

const AppDetailDialog: React.FC<AppDetailDialogProps> = ({ app, open, onOpenChange, trigger, onInstall, onUpdate, upgradeAllowed = true, onIgnoreUpdate, onUnignoreUpdate, onUninstall, operation }) => {
  const locale = useLocale();
  if (!app || app.link_only) return null;

  const isInstalled = app.installed;
  const canUpdate = isInstalled && app.has_update;
  const version = isInstalled ? installedVersionLabel(app) : app.latest_version;
  const nextVersion = canUpdate && availableVersionLabel(app);

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'running': return 'text-success fill-success';
      case 'stopped': return 'text-warning fill-warning';
      default: return 'text-muted-foreground';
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
      <DialogContent
        tabIndex={-1}
        onOpenAutoFocus={focusDialog}
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] flex-col rounded-2xl p-5 outline-none sm:max-w-md sm:rounded-2xl sm:p-6"
        onCloseAutoFocus={event => {
          event.preventDefault();
          if (!document.querySelector('[aria-modal="true"], [role="dialog"], [role="alertdialog"]')) {
            trigger?.focus({ preventScroll: true });
          }
        }}
      >
        <DialogHeader>
          <div className="flex items-center gap-3 pr-6 text-left">
            <AppIcon app={app} />
            <div className="flex-1 min-w-0">
              <DialogTitle className="text-xl font-bold tracking-tight [overflow-wrap:anywhere]">{app.display_name}</DialogTitle>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {app.third_party && <Badge variant="secondary" className="bg-source/10 font-semibold text-source">{t('第三方')}</Badge>}
                {isInstalled ? (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Circle className={`h-2 w-2 ${getStatusColor(app.status)}`} />
                    <span>{getStatusText(app.status)}</span>
                  </div>
                ) : (
                  <span className="text-xs text-muted-foreground">{t('未安装')}</span>
                )}
                {canUpdate && (
                  <Badge variant="secondary" className="bg-primary/10 text-primary border-0 font-medium px-1.5 h-5 text-xs rounded-full">
                    {t('有更新')}
                  </Badge>
                )}
                {app.update_ignored && (
                  <Badge variant="secondary" className="bg-muted text-muted-foreground border-0 font-medium px-1.5 h-5 text-xs rounded-full gap-0.5">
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
              <DialogDescription className="mb-4 text-[15px] leading-relaxed text-foreground">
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
          {(version || nextVersion) && (
            <DetailRow icon={Tag} label={t('版本')}>
              <div className="flex flex-wrap items-center gap-2">
                {version && <span>v{version}</span>}
                {nextVersion && (
                  <>
                    {version && <span className="text-muted-foreground">→</span>}
                    <span className="font-medium text-primary">v{nextVersion}</span>
                  </>
                )}
                {!isInstalled && <span className="text-xs text-muted-foreground">{t('(最新)')}</span>}
              </div>
            </DetailRow>
          )}

          {app.service_port ? (
            <DetailRow icon={Network} label={t('服务端口')}>
              {app.service_port}
            </DetailRow>
          ) : null}

          {app.platform && (
            <DetailRow icon={Cpu} label={t('支持平台')}>
              {app.platform}
            </DetailRow>
          )}

          {app.updated_at && (
            <DetailRow icon={Clock} label={t('最近更新')}>
              {formatDate(app.updated_at)}
            </DetailRow>
          )}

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

          {app.third_party && app.source_url && /^https?:\/\//i.test(app.source_url) && (
            <DetailRow icon={ExternalLink} label={t('查看来源')}>
              <a href={app.source_url} target="_blank" rel="noopener noreferrer" className="break-all text-primary hover:underline">
                {app.source_url.replace(/^https?:\/\//, '')}
              </a>
            </DetailRow>
          )}
          {app.release_url && app.release_url !== app.source_url && (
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
              className="rounded-xl px-3 text-[13px] text-muted-foreground hover:text-destructive hover:bg-destructive/10"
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
              className="rounded-xl px-3 text-[13px] text-muted-foreground"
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
              className="rounded-xl px-3 text-[13px]"
            >
              <BellOff data-icon="inline-start" aria-hidden />
              {t('忽略更新')}
            </Button>
          )}
        </div>
        <Separator className="has-[+div:empty]:hidden" />
        <div className="flex flex-wrap items-center justify-end gap-2 empty:hidden">
          {hasPackageDownload(app) && <ManualDownloadButton appname={app.appname} prominent={canUpdate && !upgradeAllowed} className="mr-auto h-10" />}
          {operation ? (
            <Button size="sm" disabled className="rounded-xl px-3 text-[13px]">
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              {stepText(operation.step)}
            </Button>
          ) : !isInstalled ? (
            <Button
              size="sm"
              onClick={() => { onOpenChange(false); onInstall(app); }}
              className="store-action h-10 rounded-xl px-5 text-sm font-semibold"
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
              className="store-action h-10 rounded-xl px-5 text-sm font-semibold"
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
