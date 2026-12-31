import { ChevronDown, ShieldAlert } from 'lucide-react';
import type { PackageRisk } from '@/api/client';
import { ManualDownloadButton } from './ManualDownloadButton';
import { t } from '@/lib/i18n';
import { focusDialog } from '@/lib/dialogFocus';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

interface Props {
  risk: PackageRisk;
  appDisplayName?: string;
  operation: 'install' | 'update';
  onDecision: (accepted: boolean) => void;
}

export default function PackageRiskDialog({ risk, appDisplayName, operation, onDecision }: Props) {
  const details = [
    ...(appDisplayName && appDisplayName !== risk.appname ? [[t('应用标识'), risk.appname]] : []),
    [t('签名状态'), risk.status],
    [t('原因'), risk.reason],
    [t('安装包指纹'), risk.fingerprint],
  ];

  return (
    <AlertDialog open onOpenChange={open => { if (!open) onDecision(false); }}>
      <AlertDialogContent tabIndex={-1} onOpenAutoFocus={focusDialog}
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-4 p-5 outline-none sm:p-6">
        <AlertDialogHeader className="shrink-0 text-left">
          <AlertDialogTitle className="flex items-center gap-3 text-xl font-bold tracking-tight">
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-warning/10 text-warning">
              <ShieldAlert aria-hidden className="size-6" />
            </span>
            {t('此安装包未签名')}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto [overflow-wrap:anywhere]">
          <AlertDialogDescription className="text-foreground" asChild>
            <div className="space-y-3 leading-relaxed">
              <div className="rounded-xl bg-muted px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-2">
                  <bdi className="text-base font-bold">{appDisplayName || risk.appname}</bdi>
                  <bdi className="ml-auto font-medium tabular-nums text-muted-foreground">{risk.version}</bdi>
                </div>
              </div>
              <p>{t('无法验证发布者身份。安装被篡改的 FPK 可能导致数据泄露或丢失。')}</p>
              <p className="text-muted-foreground">{t('请通过可信渠道核对指纹，确认来源可靠后再继续。本次确认仅对该安装包有效。')}</p>
              {operation === 'update' && <p className="font-medium text-warning">{t('升级时请保留数据，不要先卸载应用。')}</p>}
            </div>
          </AlertDialogDescription>
          <details className="group text-sm">
            <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-lg font-semibold text-primary focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
              {t('指纹与签名详情')}
              <ChevronDown aria-hidden className="size-4 group-open:rotate-180" />
            </summary>
            <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl bg-muted p-3 text-xs">
              {details.map(([label, value]) => (
                <div className="contents" key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="select-all whitespace-pre-wrap font-mono"><bdi>{value}</bdi></dd>
                </div>
              ))}
            </dl>
          </details>
        </div>
        <AlertDialogFooter className="grid grid-cols-[auto_1fr] items-center gap-2 border-t pt-3 sm:flex sm:flex-row sm:space-x-0">
          <ManualDownloadButton appname={risk.appname} className="col-span-2 mr-auto px-1" onDownload={() => onDecision(false)} />
          <AlertDialogCancel className="mt-0 h-10 rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
            {t('取消')}
          </AlertDialogCancel>
          <Button type="button" className="h-auto min-h-10 rounded-xl bg-warning font-semibold whitespace-normal text-white hover:bg-warning/90 dark:text-background" onClick={() => onDecision(true)}>
            {operation === 'install' ? t('我了解风险，继续安装') : t('我了解风险，继续更新')}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
