import { Monitor, Moon, Sun } from 'lucide-react';
import { useTheme, type ThemePreference } from '../context/ThemeContext';

const OPTIONS: readonly { value: ThemePreference; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
];

/** Material 3 segmented button: Light (default) / Dark / System. */
export function ThemeSwitcher() {
  const { preference, setPreference } = useTheme();

  return (
    <div role="group" aria-label="Theme" className="inline-flex">
      {OPTIONS.map(({ value, label, icon: Icon }, index) => {
        const selected = preference === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={selected}
            title={`${label} theme`}
            onClick={() => setPreference(value)}
            className={`inline-flex h-10 sm:h-8 items-center gap-1.5 border border-outline px-2.5 sm:px-3 text-xs font-semibold whitespace-nowrap transition-colors ${
              index === 0 ? 'rounded-l-full' : '-ml-px'
            } ${index === OPTIONS.length - 1 ? 'rounded-r-full' : ''} ${
              selected
                ? 'bg-secondary-container text-on-secondary-container'
                : 'text-on-surface-variant hover:bg-surface-container'
            }`}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            {label}
          </button>
        );
      })}
    </div>
  );
}
