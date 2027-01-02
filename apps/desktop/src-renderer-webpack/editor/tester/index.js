// AgentWarp: where agents try out the project. A copy of it runs here, in a window that is never shown, so
// the user's own stage, sound, keys and mouse are left alone.
//
// Only what runs and draws a project is here: no editor, no blocks on a screen, no sound. It is started for the
// first test and closed when there has been none for a while (src-main/tester.js).
import time from './time';
import {BitmapAdapter} from '@turbowarp/scratch-svg-renderer';
import ScratchStorage from '@turbowarp/scratch-storage';
import Renderer from 'scratch-render';
import VM from 'scratch-vm';
import sb3 from 'scratch-vm/src/serialization/sb3';
import attachEngine from '../gui/engine';
import {LiveEditor} from '../gui/live/live-core.mjs';
import {SilentAudio} from './silent-audio.mjs';

const GALLERY = 'https://extensions.turbowarp.org/';
/** Canvas pixels for each pixel of the stage, as on a sharp screen. The renderer multiplies by the screen's own. */
const SCALE = 2 / (window.devicePixelRatio || 1);
/** Real time for one call. The agent gives up soon after. */
const LIMIT = 30000;

// On the page, because where a click lands is worked out from the size it has there.
const canvas = document.body.appendChild(document.createElement('canvas'));
const renderer = new Renderer(canvas);
const storage = new ScratchStorage();
const vm = new VM();
vm.attachStorage(storage);
vm.attachRenderer(renderer);
vm.attachV2BitmapAdapter(new BitmapAdapter());
vm.attachAudioEngine(new SilentAudio());
attachEngine(vm);

// The user has already decided which extensions this project may use. Here nobody can be asked, so whatever
// else would need a question is off.
const no = () => false;
Object.assign(vm.securityManager, {
  getSandboxMode: (url) => (url.startsWith(GALLERY) ? 'unsandboxed' : 'iframe'),
  canLoadExtensionFromProject: () => true,
  rewriteExtensionURL: (url) => (url.startsWith(GALLERY) ? url.replace(GALLERY, 'tw-extensions://./') : url),
  canFetch: (url) => url.startsWith(GALLERY),
  canOpenWindow: no, canRedirect: no, canRecordAudio: no, canRecordVideo: no, canReadClipboard: no, canNotify: no, canGeolocate: no, canEmbed: no, canDownload: no
});

const fit = () => {
  const {stageWidth, stageHeight} = vm.runtime;
  canvas.style.width = `${stageWidth}px`;
  canvas.style.height = `${stageHeight}px`;
  renderer.resize(stageWidth * SCALE, stageHeight * SCALE);
};
vm.on('STAGE_SIZE_CHANGED', fit);

// The debugger's blocks write to the answer of the test. Nothing can be paused here.
for (const [name, rest, ...args] of [['log', ' %s', 'content'], ['warn', ' %s', 'content'], ['error', ' %s', 'content'], ['breakpoint', ''], ['start timer', ' %s', 'label'], ['stop timer', ' %s', 'label']]) {
  vm.addAddonBlock({procedureCode: `\u200B\u200B${name}\u200B\u200B${rest}`, arguments: args, hidden: true, callback: () => {}});
}

const live = new LiveEditor({vm, sb3, busyTimeout: 0, maxPlay: 60000});

/** Browsers read images on the side. Without this, costumes would be missing in the first frames. */
const isLoading = () => renderer._allSkins.some((skin) => skin && skin.isLoading && skin.isLoading());
const imagesReady = (patience = 3000) => {
  if (!isLoading()) return null;
  const end = time.real.now() + patience;
  return (async () => {
    while (isLoading() && time.real.now() < end) await new Promise((resolve) => time.real.setTimeout(resolve, 4));
  })();
};

const TYPES = {svg: 'ImageVector', png: 'ImageBitmap', jpg: 'ImageBitmap', jpeg: 'ImageBitmap', bmp: 'ImageBitmap', gif: 'ImageBitmap', wav: 'Sound', mp3: 'Sound'};
const EMPTY = new Uint8Array(1);
/** Names of the files that are loaded: a changed project brings only what is new. */
const store = (name, data) => {
  const [id, format] = [name.slice(0, name.lastIndexOf('.')), name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
  storage.builtinHelper._store(storage.AssetType[TYPES[format] || 'Font'], format, data, id);
};

/** What takes long to load, as text: a project with the same has only other scripts and values. */
const heavyParts = (project) => JSON.stringify([
  project.extensions, project.extensionURLs, project.customFonts,
  project.targets.map((t) => [
    t.name, t.isStage,
    t.costumes.map((c) => [c.name, c.assetId, c.dataFormat, c.bitmapResolution, c.rotationCenterX, c.rotationCenterY]),
    t.sounds.map((s) => [s.name, s.assetId, s.rate, s.sampleCount])
  ])
]);
let loaded = null;

/** Take over the scripts, values and places of a project whose images are all there already. */
const update = (project) => {
  const {runtime} = vm;
  runtime.stopAll();
  const originals = runtime.targets.filter((t) => t.isOriginal);
  const pairs = project.targets.map((json) => [json, originals.find((t) => t.isStage === json.isStage && t.getName() === json.name)]);
  for (const [json, target] of pairs) {
    const {blocks} = target;
    blocks._blocks = {};
    blocks._scripts = [];
    for (const block of Object.values(sb3.deserializeBlocks(json.blocks))) blocks.createBlock(block);
    blocks.resetCache();

    // [name, type, value]
    const values = new Map();
    for (const [id, [name, value]] of Object.entries(json.variables)) values.set(id, [name, '', value]);
    for (const [id, [name, value]] of Object.entries(json.lists)) values.set(id, [name, 'list', value]);
    for (const [id, name] of Object.entries(json.broadcasts)) values.set(id, [name, 'broadcast_msg', name]);
    for (const [id, variable] of Object.entries(target.variables)) {
      const now = values.get(id);
      if (!now || now[0] !== variable.name || now[1] !== variable.type) delete target.variables[id];
    }
    for (const [id, [name, type, value]] of values) {
      if (!target.variables[id]) target.createVariable(id, name, type, false);
      target.variables[id].value = value;
    }

    target.clearEffects();
    target.volume = json.volume;
    target.setCostume(json.currentCostume);
    if (json.isStage) {
      Object.assign(target, {tempo: json.tempo, videoTransparency: json.videoTransparency, videoState: json.videoState});
      continue;
    }
    target.setRotationStyle(json.rotationStyle);
    target.setDirection(json.direction);
    target.setSize(json.size);
    target.setXY(json.x, json.y, true);
    target.setVisible(json.visible);
    target.setDraggable(json.draggable);
  }
  for (const [, target] of pairs.filter(([json]) => !json.isStage).sort(([a], [b]) => a.layerOrder - b.layerOrder)) target.goToFront();
  const pen = runtime.ext_pen;
  if (pen && pen._penSkinId >= 0) renderer.penClear(pen._penSkinId);
  runtime.ioDevices.clock.resetProjectTimer();
  runtime.handleProjectLoaded();
};

const loadAll = async (project) => {
  for (const target of project.targets) for (const s of target.sounds) store(s.md5ext || `${s.assetId}.${s.dataFormat}`, EMPTY);
  await vm.loadProject(project).catch((error) => { throw new Error(typeof error === 'string' ? error : error.message || String(error)); });
};

const load = async ({json, assets, settings}) => {
  for (const [name, data] of Object.entries(assets)) store(name, data);
  const project = JSON.parse(json);
  const heavy = heavyParts(project);
  if (heavy === loaded) update(project);
  else {
    loaded = null;
    await loadAll(project);
    loaded = heavy;
  }
  vm.setStageSize(settings.width, settings.height);
  // Frames are made by time.run(), so the VM's own loop never starts.
  vm.setFramerate(settings.framerate || 60);
  vm.setTurboMode(!!settings.turbo);
  vm.setRuntimeOptions(settings.runtimeOptions);
  vm.postIOData('userData', {username: settings.username});
  renderer.setUseHighQualityRender?.(!!settings.highQualityPen);
  fit();
  // Thousands of costumes take a while. A test must not begin with some of them missing.
  await imagesReady(60000);
  return {};
};

/** A script that is only there for this test. Sprites have other ids here than in the editor. */
const addScript = async ({sprite, ops, variables}) => {
  const stage = vm.runtime.getTargetForStage();
  const {scripts} = await live.call('apply', {sprite, ops, variables: variables.map((v) => ({...v, targetId: stage.id}))});
  return scripts[0].top;
};

const call = async (method, {script, ...params}) => {
  if (method === 'load') return time.load(() => load(params));
  if (script) params.script = await time.load(() => addScript(script));
  const {result, late, frames} = await time.run(() => live.call(method, params), {
    frameLength: () => 1000 / (vm.runtime.frameLoop.framerate || 60),
    step: () => vm.runtime._step(),
    ready: () => imagesReady(),
    limit: LIMIT
  });
  if (late) throw Object.assign(new Error(`This project needs more than ${LIMIT / 1000} seconds of computing for that. Test a shorter part.`), {code: 'too-long'});
  if (method !== 'play' || frames.length < 2) return result;
  const sorted = [...frames].sort((a, b) => a - b);
  const round = (ms) => Math.round(ms * 10) / 10;
  // The project always gets all of its frames here. What they cost says whether it would keep up on a screen.
  return {...result, fps: undefined, frameMs: {typical: round(sorted[sorted.length >> 1]), slowest: round(sorted[sorted.length - 1])}};
};

AgentWarpTester.onCall((method, params) => call(method, params).then(
  (result) => ({result}),
  (error) => ({error: {code: error.code || 'internal', message: String(error.message || error), data: error.data}})
));
