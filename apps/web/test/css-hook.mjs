// Ignore CSS side-effect imports when running @agentchat/web tests under Node.
export async function load(url, context, nextLoad) {
  if (/\.css(?:$|\?)/.test(url)) return { format: 'module', shortCircuit: true, source: 'export default {};' };
  return nextLoad(url, context);
}
