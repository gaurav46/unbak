import type { ScreenId } from '../lib/screenMeta';
import { SkeletonScreenShell } from './Skeleton';

export interface ScreenLoadingFallbackProps {
  /** Active screen being lazy-loaded so the skeleton shell matches its geometry. */
  screen?: ScreenId;
}

export function ScreenLoadingFallback({ screen }: ScreenLoadingFallbackProps) {
  return <SkeletonScreenShell screen={screen} />;
}
