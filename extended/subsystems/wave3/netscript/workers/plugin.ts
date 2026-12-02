/** Generated workers control-plane module. */

export const NETSCRIPT_CONTRIBUTION_BUILDERS = [
  { callee: 'defineJob', axis: 'jobs' },
  { callee: 'defineTask', axis: 'tasks' },
  { callee: 'defineWorkflow', axis: 'workflows' },
] as const;

export { workersPlugin } from '@netscript/plugin-workers';
