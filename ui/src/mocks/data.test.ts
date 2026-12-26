import { describe, expect, it } from 'vitest';
import { getLowerEnvForbiddenActions } from './data';

describe('getLowerEnvForbiddenActions', () => {
  it('matches server lower-env forbidden actions including noise and categorical', () => {
    expect(getLowerEnvForbiddenActions('lower-env', 'phi.direct')).toEqual([
      'keep',
      'generalize',
      'cast',
      'noise',
      'categorical',
    ]);
    expect(getLowerEnvForbiddenActions('lower-env', 'free_text_possible_phi')).toEqual([
      'keep',
      'generalize',
      'cast',
      'noise',
      'categorical',
    ]);
    expect(getLowerEnvForbiddenActions('lower-env', 'secret')).toEqual([
      'keep',
      'redact',
      'generalize',
      'cast',
      'noise',
      'categorical',
    ]);
  });

  it('allows all actions for non-sensitive labels and prod-analytics', () => {
    for (const label of ['phi.quasi', 'pii', 'confidential', 'public', null, undefined] as const) {
      expect(getLowerEnvForbiddenActions('lower-env', label)).toEqual([]);
    }
    for (const label of ['phi.direct', 'free_text_possible_phi', 'secret'] as const) {
      expect(getLowerEnvForbiddenActions('prod-analytics', label)).toEqual([]);
    }
  });
});
