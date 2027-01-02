// AgentWarp: how projects run. Takes the place of scratch-gui's src/lib/ttw/bridge.js (webpack.config.cjs).
//
// scratch-vm and scratch-render come from TurboWarp's experimental WebAssembly branches, which belong together:
// scripts become WebAssembly and hand their pen lines and stamps to the renderer in batches. scratch-vm leaves
// that off unless it is asked for. Scripts it cannot do that way run as JavaScript, as in TurboWarp.
import SVGSkin from 'scratch-render/src/SVGSkin';
import {useSheets} from './fast/svg-sheets.mjs';

useSheets(SVGSkin);

export default (vm) => {
  vm.setCompilerOptions({wasm: true});
};
