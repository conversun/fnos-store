import { LocalizedDialogContent as DialogContent } from './LocalizedDialogContent';
import { focusDialog } from '@/lib/dialogFocus';
import { t, useLocale, localizeMessage } from '@/lib/i18n';
import React from 'react';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Progress } from './TransferProgress';
import { Button } from "@/components/ui/button"
import { formatSpeed, formatProgress } from "@/lib/utils"

interface ProgressOverlayProps {
  visible: boolean;
  message: string;
  progress: number;
  speed?: number;
  mirror?: string;
  downloaded?: number;
  total?: number;
  onCancel?: () => void;
  onDismiss?: () => void;
}

const ProgressOverlay: React.FC<ProgressOverlayProps> = ({ visible, message, progress, speed, mirror, downloaded, total, onCancel, onDismiss }) => {
  useLocale();
  return (
    <Dialog open={visible} onOpenChange={() => {}}>
      <DialogContent tabIndex={-1} onOpenAutoFocus={focusDialog}
        className="outline-none sm:max-w-sm [&>button]:hidden"
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t('正在处理...')}</DialogTitle>
        </DialogHeader>
        
        <div className="flex flex-col gap-2 py-2">
          <div className="flex justify-between text-sm text-muted-foreground">
            <span>{localizeMessage(message)}</span>
            <span>{Math.round(progress)}%</span>
          </div>
          <Progress value={progress} aria-label={localizeMessage(message)} className="w-full" />
          {mirror && <span className="truncate text-xs text-muted-foreground">{localizeMessage(mirror)}</span>}
          {speed != null && speed > 0 && (
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{formatSpeed(speed)}</span>
              {downloaded != null && total != null && total > 0 && (
                <span>{formatProgress(downloaded, total)}</span>
              )}
            </div>
          )}
        </div>

        {(onCancel || onDismiss) && (
          <div className="flex justify-end pt-2">
            {onCancel ? (
              <Button variant="ghost" size="sm" onClick={onCancel}>
                {t('取消')}
              </Button>
            ) : (
              <Button variant="ghost" size="sm" onClick={onDismiss}>
                {t('关闭')}
              </Button>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default ProgressOverlay;
