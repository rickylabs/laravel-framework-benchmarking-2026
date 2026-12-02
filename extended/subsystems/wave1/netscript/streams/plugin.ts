/** Generated streams control-plane module. Storage is ephemeral by default; opt in through NetScript.Plugins.streams.DataDirectories.STREAMS_DATA_DIR for AppHost-provisioned storage. */

export const NETSCRIPT_CONTRIBUTION_BUILDERS = [
  { callee: 'defineStreamSchema', axis: null },
] as const;

export { streamsPlugin } from '@netscript/plugin-streams';
