import { LocalizedDialogContent as DialogContent } from './LocalizedDialogContent';
import { t, useLocale } from '@/lib/i18n';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { AlertTriangle } from 'lucide-react';
import type { PackageVerificationInfo } from '@/api/client';

interface UnsignedPackageDialogProps {
  open: boolean;
  info: PackageVerificationInfo | null;
  onCancel: () => void;
  onConfirm: () => void;
}

// Shown only when the daemon reports status="unsigned". "invalid" and
// "unavailable" never reach here — the backend refuses them outright, because
// a mismatched or unverifiable signature is not something a user should be
// able to click through.
export function UnsignedPackageDialog({ open, info, onCancel, onConfirm }: UnsignedPackageDialogProps) {
  useLocale();
  if (!info) return null;

  const rows: Array<[string, string]> = [
    [t('应用'), info.app_name],
    [t('目标版本'), info.version],
    [t('发布者'), info.publisher || '—'],
    [t('指纹'), info.fingerprint_prefix || '—'],
  ];

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-amber-500 shrink-0" />
            <DialogTitle className="text-base">{t('未签名安装包')}</DialogTitle>
          </div>
          <DialogDescription className="leading-relaxed">
            {t('飞牛应用中心无法验证该安装包的签名。继续更新意味着你信任此发布者提供的这个版本。')}
          </DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          {rows.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-4 py-1">
              <span className="text-muted-foreground shrink-0">{label}</span>
              <span className="font-mono truncate text-right" title={value}>{value}</span>
            </div>
          ))}
        </div>

        <p className="text-xs text-muted-foreground leading-relaxed">
          {t('如果发布者不是你信任的来源，请取消更新。可在设置中开启“信任本商店的未签名包”以跳过此提示；签名无效的包始终会被拒绝。')}
        </p>

        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>{t('取消')}</Button>
          <Button onClick={onConfirm}>{t('继续更新')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default UnsignedPackageDialog;
