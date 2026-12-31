// AgentWarp: connects the live editing core to this editor window, and the pane under the stage.
import AddonHooks from 'scratch-gui/src/addons/hooks';
import {isPaused, setPaused} from 'scratch-gui/src/addons/addons/debugger/module.js';
import sb3 from 'scratch-vm/src/serialization/sb3';
import {LiveEditor} from './live-core.mjs';
import installPane from './pane';

const getBlockly = () => window.ScratchBlocks || AddonHooks.blockly || null;
const getWorkspace = () => {
  if (AddonHooks.blocklyWorkspace) return AddonHooks.blocklyWorkspace;
  const Blockly = getBlockly();
  return Blockly && Blockly.getMainWorkspace ? Blockly.getMainWorkspace() : null;
};

const start = (store) => {
  const getGUI = () => store.getState().scratchGui;
  const pane = installPane({
    getLocale: () => store.getState().locales.locale,
    onUndo: () => live.call('undo').catch((error) => window.alert(error.message))
  });
  const live = new LiveEditor({
    vm: getGUI().vm,
    sb3,
    getBlockly,
    getWorkspace,
    pauser: {isPaused, setPaused},
    getTitle: () => getGUI().projectTitle,
    onJournal: (count) => pane.setEdits(count)
  });
  AgentWarpDesktop.onCall((method, params) => live.call(method, params).then(
    (result) => ({result}),
    (error) => ({error: {code: error.code || 'internal', message: String(error.message || error), data: error.data}})
  ));
};

const waitForStore = () => {
  const store = AddonHooks.appStateStore;
  if (store && store.getState().scratchGui && store.getState().scratchGui.vm) start(store);
  else setTimeout(waitForStore, 50);
};
waitForStore();
