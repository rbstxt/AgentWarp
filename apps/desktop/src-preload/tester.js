const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('AgentWarpTester', {
  onCall: (handler) => {
    ipcRenderer.on('agentwarp-test-call', (event, {id, method, params}) => {
      Promise.resolve(handler(method, params))
        .catch((error) => ({error: {code: 'internal', message: String(error)}}))
        .then((reply) => ipcRenderer.send('agentwarp-test-reply', id, reply));
    });
    ipcRenderer.send('agentwarp-test-ready');
  }
});
