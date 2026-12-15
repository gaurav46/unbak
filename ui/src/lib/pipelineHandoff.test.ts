import { describe, expect, it } from 'vitest';
import { pipelineHandoff } from './pipelineHandoff';

describe('pipelineHandoff', () => {
  it('offers Create Pipeline with the policy preselected when the user can manage pipelines', () => {
    expect(pipelineHandoff(true, 'policy-1')).toEqual({
      label: 'Create Pipeline',
      route: { screen: 'pipelines', params: { policyId: 'policy-1' } },
    });
    expect(pipelineHandoff(true, null).route).toEqual({ screen: 'pipelines', params: {} });
  });

  it('offers only navigation, without a policy preselection, when the user cannot manage pipelines', () => {
    expect(pipelineHandoff(false, 'policy-1')).toEqual({
      label: 'Open Pipelines',
      route: { screen: 'pipelines', params: {} },
    });
  });
});
