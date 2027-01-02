const {contextBridge, ipcRenderer} = require('electron');

// Without WebGL, for example, the page does not get far enough to answer.
let started = false;
window.addEventListener('error', (event) => {
  if (!started) ipcRenderer.send('agentwarp-test-failed', String(event.message));
});

contextBridge.exposeInMainWorld('AgentWarpTester', {
  onCall: (handler) => {
    ipcRenderer.on('agentwarp-test-call', (event, {id, method, params}) => {
      Promise.resolve(handler(method, params))
        .catch((error) => ({error: {code: 'internal', message: String(error)}}))
        .then((reply) => ipcRenderer.send('agentwarp-test-reply', id, reply));
    });
    started = true;
    ipcRenderer.send('agentwarp-test-ready');
  }
});
