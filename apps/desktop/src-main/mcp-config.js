// How to start AgentWarp's MCP server (packages/live/mcp.ts), for T3 Code's MCP settings.
const path = require('path');
const {app} = require('electron');

const getMcpConfig = () => {
  const script = app.isPackaged ?
    path.join(process.resourcesPath, 'agentwarp', 'packages', 'live', 'mcp.ts') :
    path.resolve(__dirname, '../../../packages/live/mcp.ts');
  // Electron's own Node, so nothing else has to be installed. There is no token in here: the server
  // finds the running app through a file only this user can read (see live-server.js).
  return JSON.stringify({
    agentwarp: {command: process.execPath, args: [script], env: {ELECTRON_RUN_AS_NODE: '1'}}
  }, null, 2);
};

module.exports = {getMcpConfig};
