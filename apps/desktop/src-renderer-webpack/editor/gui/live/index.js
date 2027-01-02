// AgentWarp: connects the live editing core to this editor window, and the pane under the stage.
import AddonChannels from 'scratch-gui/src/addons/channels';
import upstreamMeta from 'scratch-gui/src/addons/generated/upstream-meta.json';
import AddonHooks from 'scratch-gui/src/addons/hooks';
import AddonSettings from 'scratch-gui/src/addons/settings-store-singleton';
import {getRunningThread, isPaused, setPaused, singleStep} from 'scratch-gui/src/addons/addons/debugger/module.js';
import {openRestorePointModal} from 'scratch-gui/src/reducers/modals';
import {getIsShowingProject} from 'scratch-gui/src/reducers/project-state';
import {setUsername, setUsernameInvalid} from 'scratch-gui/src/reducers/tw';
import sb3 from 'scratch-vm/src/serialization/sb3';
import catalog from '../../../../../../packages/core/catalog/blocks.json';
import {fixNeighbours} from '../fast/blockly.mjs';
import {KeptBlocks} from '../fast/kept-blocks.mjs';
import {LiveEditor} from './live-core.mjs';
import installPane from './pane';
import makeVersions from './versions';
import makeVersionsDialog from './versions-dialog';

const getBlockly = () => window.ScratchBlocks || AddonHooks.blockly || null;
const getWorkspace = () => {
  if (AddonHooks.blocklyWorkspace) return AddonHooks.blocklyWorkspace;
  const Blockly = getBlockly();
  return Blockly && Blockly.getMainWorkspace ? Blockly.getMainWorkspace() : null;
};

/** Monitors take their place only when they appear, and remember it. Moving one later is up to the GUI. */
const makeMonitorView = (store) => {
  const rects = () => store.getState().scratchGui.monitorLayout.monitors;
  return {
    size: (id) => {
      const rect = rects()[id];
      return rect ? [rect.lowerEnd.x - rect.upperStart.x, rect.lowerEnd.y - rect.upperStart.y] : null;
    },
    /** Wait until it is on the stage, or gone from it. */
    settle: async (id, shown) => {
      const end = Date.now() + 1500;
      while (!!rects()[id] !== shown && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 16));
    },
    move: (id, x, y) => {
      const rect = rects()[id];
      const element = document.querySelector(`.monitor-overlay [data-id="${CSS.escape(id)}"]`);
      if (!rect || !element) return;
      // Relative: a monitor the user has dragged is also shifted by a transform.
      element.style.left = `${(parseFloat(element.style.left) || 0) + x - rect.upperStart.x}px`;
      element.style.top = `${(parseFloat(element.style.top) || 0) + y - rect.upperStart.y}px`;
      store.dispatch({type: 'scratch-gui/monitors/MOVE_MONITOR_RECT', monitorId: id, newX: x, newY: y});
    }
  };
};

/** Turn an addon on or off, as the switch in the addon settings does. It stays that way. */
const setAddonEnabled = (id, enabled) => {
  if (AddonSettings.getAddonEnabled(id) === enabled) return;
  const settings = JSON.parse(JSON.stringify(AddonSettings.store));
  settings[id].enabled = enabled;
  AddonSettings.setStore(settings); // Starts the addon.
  AddonSettings.saveToLocalStorage();
  AddonChannels.changeChannel.postMessage({version: upstreamMeta.commit, store: AddonSettings.store});
};
const enableDebugger = () => setAddonEnabled('debugger', true);
window.agentwarpSetAddon = setAddonEnabled; // for e2e/run.mjs

const start = (store) => {
  const getGUI = () => store.getState().scratchGui;
  const versions = makeVersions(store, () => live);
  const versionsDialog = makeVersionsDialog({
    versions,
    getLocale: () => store.getState().locales.locale,
    getTitle: () => getGUI().projectTitle,
    openRestorePoints: () => store.dispatch(openRestorePointModal())
  });
  const pane = installPane({
    onVersions: () => versionsDialog.open(),
    getLocale: () => store.getState().locales.locale,
    isRtl: () => store.getState().locales.isRtl,
    getWorkspace,
    resizeWorkspace: (workspace) => getBlockly().svgResize(workspace),
    onUndo: () => live.call('undo').catch((error) => window.alert(error.message))
  });
  const live = new LiveEditor({
    vm: getGUI().vm,
    sb3,
    getBlockly,
    getWorkspace,
    pauser: {isPaused, setPaused, singleStep, getRunningThread, enableDebugger},
    monitorView: makeMonitorView(store),
    username: {
      get: () => getGUI().tw.username,
      set: (username) => {
        store.dispatch(setUsername(username));
        store.dispatch(setUsernameInvalid(false));
      }
    },
    isReady: () => getIsShowingProject(getGUI().projectState.loadingState),
    getTitle: () => getGUI().projectTitle,
    versions,
    blockSpecs: catalog.blocks,
    onJournal: (count) => pane.setEdits(count)
  });
  // Something in the editor went to another tab, for example to show a block or an asset.
  let {activeTabIndex} = getGUI().editorTab;
  store.subscribe(() => {
    const now = getGUI().editorTab.activeTabIndex;
    if (now === activeTabIndex) return;
    activeTabIndex = now;
    pane.showEditor();
  });
  AgentWarpDesktop.onCall((method, params) => live.call(method, params).then(
    (result) => ({result}),
    (error) => ({error: {code: error.code || 'internal', message: String(error.message || error), data: error.data}})
  ));
};

/** Large projects: see ../fast. The blocks come later than the rest of the editor. */
const speedUp = (vm) => {
  const Blockly = getBlockly();
  if (!Blockly || !getWorkspace()) {
    setTimeout(() => speedUp(vm), 50);
    return;
  }
  fixNeighbours(Blockly);
  const kept = new KeptBlocks({vm, Blockly, getWorkspace});
  // Many addons change how blocks look.
  for (const type of ['setting-changed', 'addon-changed']) AddonSettings.addEventListener(type, () => kept.clear());
  window.agentwarpKept = kept; // for e2e/run.mjs
};

const waitForStore = () => {
  const store = AddonHooks.appStateStore;
  if (store && store.getState().scratchGui && store.getState().scratchGui.vm) {
    start(store);
    speedUp(store.getState().scratchGui.vm);
  } else {
    setTimeout(waitForStore, 50);
  }
};
waitForStore();
