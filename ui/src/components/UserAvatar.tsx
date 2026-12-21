import { User } from 'lucide-react';

type UserAvatarSize = 'sm' | 'md';

const CONTAINER_SIZE_CLASSES: Record<UserAvatarSize, string> = {
  sm: 'h-7 w-7',
  md: 'h-8 w-8',
};

const ICON_SIZE_CLASSES: Record<UserAvatarSize, string> = {
  sm: 'h-3.5 w-3.5',
  md: 'h-4 w-4',
};

export interface UserAvatarProps {
  /** Visual diameter of the avatar circle. Defaults to "md". */
  size?: UserAvatarSize;
  /** Additional classes applied to the outer decorative circle. */
  className?: string;
}

/**
 * Shared decorative user avatar rendered with a non-textual icon and `aria-hidden="true"` so
 * interactive account triggers never expose conflicting standalone initials to voice control or
 * screen readers.
 */
export function UserAvatar({ size = 'md', className }: UserAvatarProps) {
  return (
    <span
      aria-hidden="true"
      className={[
        'flex items-center justify-center rounded-full bg-sky-50 text-sky-800',
        CONTAINER_SIZE_CLASSES[size],
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <User className={ICON_SIZE_CLASSES[size]} aria-hidden="true" />
    </span>
  );
}
