import type { AppRoute } from './router';

export interface PipelineHandoff {
  label: string;
  route: AppRoute;
}

/**
 * Forward handoff from an approved policy to Pipelines. Only users holding `pipelines:manage` are
 * offered "Create Pipeline" (which opens the create form with the policy preselected); everyone
 * else gets a plain "Open Pipelines" link so the button never promises an action the server
 * would refuse.
 */
export function pipelineHandoff(
  canManagePipelines: boolean,
  policyId: string | null,
): PipelineHandoff {
  if (canManagePipelines) {
    return {
      label: 'Create Pipeline',
      route: { screen: 'pipelines', params: policyId ? { policyId } : {} },
    };
  }
  return { label: 'Open Pipelines', route: { screen: 'pipelines', params: {} } };
}
