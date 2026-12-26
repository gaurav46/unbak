import { useMemo } from 'react';
import type { TransformPresetRecord } from '../api/types';

export interface PartitionedTransformPresets {
  builtIn: TransformPresetRecord[];
  custom: TransformPresetRecord[];
}

export function partitionTransformPresets(
  presets: readonly TransformPresetRecord[],
): PartitionedTransformPresets {
  const builtIn: TransformPresetRecord[] = [];
  const custom: TransformPresetRecord[] = [];
  for (const preset of presets) {
    if (preset.built_in) {
      builtIn.push(preset);
    } else {
      custom.push(preset);
    }
  }
  return { builtIn, custom };
}

export interface TransformPresetOptionsProps {
  presets: readonly TransformPresetRecord[];
  disabledPresetReasons?: ReadonlyMap<string, string>;
}

export function TransformPresetOptions({
  presets,
  disabledPresetReasons,
}: TransformPresetOptionsProps) {
  const { builtIn, custom } = useMemo(() => partitionTransformPresets(presets), [presets]);

  const renderOption = (preset: TransformPresetRecord) => {
    const disabledReason = disabledPresetReasons?.get(preset.id);
    const isDisabled = Boolean(disabledReason);
    return (
      <option
        key={preset.id}
        value={preset.id}
        disabled={isDisabled}
        title={disabledReason || undefined}
      >
        {isDisabled ? `${preset.name} (Blocked in lower-env)` : preset.name}
      </option>
    );
  };

  return (
    <>
      {builtIn.length > 0 && (
        <optgroup label="Built-in presets">{builtIn.map(renderOption)}</optgroup>
      )}
      {custom.length > 0 && <optgroup label="Custom presets">{custom.map(renderOption)}</optgroup>}
    </>
  );
}
