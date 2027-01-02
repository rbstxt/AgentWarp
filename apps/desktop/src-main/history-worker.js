// AgentWarp: keeps the work on histories away from the thread that serves the windows.
const {parentPort, workerData} = require('worker_threads');
const {HistoryStore} = require('./history-store');

const store = new HistoryStore(workerData.root);
/** One at a time: two windows can show the same project. */
let queue = Promise.resolve();
parentPort.on('message', ({n, method, params}) => {
  queue = queue.then(() => store[method](params)).then(
    (result) => parentPort.postMessage({n, result}),
    (error) => parentPort.postMessage({n, error: String((error && error.message) || error)})
  );
});
