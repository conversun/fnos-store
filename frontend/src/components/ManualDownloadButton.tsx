import { Download } from 'lucide-react';
import { appDownloadUrl } from '@/api/client';
import { Button } from '@/components/ui/button';
import { t } from '@/lib/i18n';
import { cn } from '@/lib/utils';

interface Props {
  appname: string;
  prominent?: boolean;
  className?: string;
  onDownload?: () => void;
}

export function ManualDownloadButton({ appname, prominent, className, onDownload }: Props) {
  return (
    <Button
      asChild
      variant={prominent ? 'default' : 'outline'}
      size={prominent ? 'default' : 'sm'}
      className={cn('rounded-full', className)}
    >
      <a href={appDownloadUrl(appname)} download aria-description={appname} onClick={onDownload}>
        <Download data-icon="inline-start" aria-hidden />
        {t('手动下载 FPK')}
      </a>
    </Button>
  );
}
