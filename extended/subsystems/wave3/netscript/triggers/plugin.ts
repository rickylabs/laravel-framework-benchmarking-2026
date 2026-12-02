/** Generated triggers control-plane module. */

export const NETSCRIPT_CONTRIBUTION_BUILDERS = [
  { callee: 'defineWebhook', axis: 'triggers' },
  { callee: 'defineScheduledTrigger', axis: 'triggers' },
  { callee: 'defineFileWatch', axis: 'triggers' },
] as const;

export { triggersPlugin } from '@netscript/plugin-triggers';
