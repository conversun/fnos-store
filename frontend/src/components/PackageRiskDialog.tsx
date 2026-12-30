import { Download, ShieldAlert } from 'lucide-react';
import { appDownloadUrl, type PackageRisk } from '@/api/client';
import { t } from '@/lib/i18n';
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
  operation: 'install' | 'update';
  onDecision: (accepted: boolean) => void;
}

export default function PackageRiskDialog({ risk, operation, onDecision }: Props) {
  const details = [
    [t('应用标识'), risk.appname],
    [t('版本'), risk.version],
    [t('签名状态'), risk.status],
    [t('原因'), risk.reason],
    [t('安装包指纹'), risk.fingerprint],
  ];

  return (
    <AlertDialog open onOpenChange={open => { if (!open) onDecision(false); }}>
      <AlertDialogContent className="flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] flex-col rounded-xl p-5 sm:p-6">
        <AlertDialogHeader className="text-left">
          <AlertDialogTitle className="flex items-center gap-2">
            <ShieldAlert aria-hidden className="size-5 shrink-0 text-amber-700 dark:text-amber-400" />
            {t('此安装包未签名')}
          </AlertDialogTitle>
        </AlertDialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto [overflow-wrap:anywhere]">
          <AlertDialogDescription className="leading-relaxed text-foreground">
            {t('无法验证发布者身份。安装被篡改的 FPK 可能导致数据泄露或丢失。请通过可信渠道核对指纹，仅在信任来源时继续。本次确认仅对下方安装包有效。')}
          </AlertDialogDescription>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-lg border bg-muted/50 p-3 text-sm">
            {details.map(([label, value]) => (
              <div className="contents" key={label}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="select-all whitespace-pre-wrap font-mono text-[13px] leading-5"><bdi>{value}</bdi></dd>
              </div>
            ))}
          </dl>
          <div className="space-y-1 text-sm text-muted-foreground">
            <a
              className="inline-flex items-center gap-1.5 font-medium text-foreground underline underline-offset-4"
              href={appDownloadUrl(risk.appname)}
              download
              onClick={() => onDecision(false)}
            >
              <Download aria-hidden className="size-4" />
              {t('下载 FPK')}
            </a>
            <p>{t('请在系统「应用中心 → 手动安装」中选择下载的 FPK 并确认签名。')}</p>
            {operation === 'update' && <p>{t('升级时请保留数据，不要先卸载应用。')}</p>}
          </div>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel className="focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background">
            {t('取消')}
          </AlertDialogCancel>
          <Button type="button" variant="destructive" className="bg-red-700 text-white hover:bg-red-800" onClick={() => onDecision(true)}>
            {operation === 'install' ? t('我了解风险，继续安装') : t('我了解风险，继续更新')}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
