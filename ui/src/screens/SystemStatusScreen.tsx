import { SystemStatusPanel } from '../components/SystemStatusPanel';
import type { AppRoute } from '../lib/router';

export interface SystemStatusScreenProps {
  onNavigate?: (route: AppRoute) => boolean | void;
}

export function SystemStatusScreen({ onNavigate }: SystemStatusScreenProps = {}) {
  return <SystemStatusPanel onNavigate={onNavigate} />;
}
