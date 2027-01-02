// AgentWarp: earlier versions of the open project, alternatives to it, and saving it to its file.
//
// Versions are kept by the app in a Git repository for each project (src-main/history-store.js). They are made
// before an agent starts changing things, after every save, before going back to another version, and when
// somebody asks for one. So going back never loses anything. Alternatives are begun, taken over and put away
// only when somebody asks for it.
import {showAlertWithTimeout} from 'scratch-gui/src/reducers/alerts';
import {closeLoadingProject, openLoadingProject} from 'scratch-gui/src/reducers/modals';
import {setProjectChanged, setProjectUnchanged} from 'scratch-gui/src/reducers/project-changed';
import {getIsShowingProject, onLoadedProject, requestProjectUpload} from 'scratch-gui/src/reducers/project-state';
import {setProjectTitle} from 'scratch-gui/src/reducers/project-title';
import {setFileHandle} from 'scratch-gui/src/reducers/tw';
import {showSaveFilePicker} from '../filesystem-api.js';
import {LiveError} from './live-util.mjs';

const MINUTE = 60 * 1000;
const CHUNK = 1024 * 1024;

const PICTURE_WIDTH = 240;

const history = (method, params) => AgentWarpDesktop.history(method, params).catch((error) => {
  // Electron puts where it came from in front.
  throw new LiveError('no-version', String((error && error.message) || error).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''));
});

/** A small picture of the stage, as a JPEG. */
const takePicture = (vm) => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), 3000);
  vm.renderer.requestSnapshot((url) => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = PICTURE_WIDTH;
      canvas.height = Math.round(PICTURE_WIDTH * image.height / image.width);
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(async (blob) => {
        clearTimeout(timer);
        resolve(blob ? new Uint8Array(await blob.arrayBuffer()) : null);
      }, 'image/jpeg', 0.8);
    };
    image.src = url;
  });
  vm.renderer.dirty = true;
  vm.renderer.draw();
});

/** @param {() => object} getLive The live editor, which knows the id of the project */
export default (store, getLive) => {
  const getGUI = () => store.getState().scratchGui;
  const {vm} = getGUI();
  /** Counts changes, to tell whether a version still has everything. */
  let changes = 0;
  let afterAgent = 0;
  /** @type {{id: string, changes: number, at: number}|null} The newest version made of this project here. */
  let last = null;
  let restoring = false;
  /** One at a time. */
  let queue = Promise.resolve();
  const inTurn = (run) => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  };
  vm.on('PROJECT_CHANGED', () => { changes++; });
  vm.runtime.on('PROJECT_LOADED', () => {
    changes++;
    afterAgent = changes;
    last = null;
    if (!restoring) setTimeout(askWhatItIs, 1500); // Until the app knows the file.
  });

  const projectId = () => getLive().projectId;
  const identify = () => {
    getLive()._identify();
    if (!projectId()) throw new LiveError('busy', 'The user is typing in the comment with the settings of the project. Try again in a moment.');
    return projectId();
  };

  /** A copy that came back from somebody, or the beginning of another work? Only the user knows. */
  const askWhatItIs = async () => {
    const id = projectId();
    if (!id) return;
    try {
      const answer = await history('opened', {id});
      if (projectId() !== id) return;
      if (answer === 'another') await getLive().call('newIdentity');
      else if (answer === 'continues') await inTurn(() => create({kind: 'returned', name: getGUI().projectTitle}));
    } catch (error) {
      console.error('AgentWarp: could not look up this project', error);
    }
  };
  setTimeout(askWhatItIs, 1500);

  const list = async () => {
    const id = projectId();
    if (!id) return {versions: [], alternative: null, alternatives: []};
    const {versions, ...others} = await history('list', {id});
    return {versions: versions.map((v) => ({...v, current: !!last && last.id === v.id && last.changes === changes})), ...others};
  };

  const ready = () => {
    if (!getIsShowingProject(getGUI().projectState.loadingState)) throw new LiveError('busy', 'A project is being loaded right now. Try again in a moment.');
  };

  /** @returns {Promise<string>} the id of a version that has everything there is now */
  const create = async (info, {merge} = {}) => {
    ready();
    const id = identify();
    // Nothing new since: that one does, unless this is to be a version of its own.
    if (last && last.changes === changes && !info.name && !merge) {
      if (info.saved) await history('markSaved', {id, version: last.id});
      return last.id;
    }
    const known = new Set(await history('files', {id}));
    const picture = await takePicture(vm);
    const at = changes;
    const json = vm.toJSON(undefined, {allowOptimization: false});
    const names = [];
    const assets = {};
    for (const {fileName, fileContent} of vm.serializeAssets()) {
      names.push(fileName);
      if (!known.has(fileName)) assets[fileName] = fileContent;
    }
    const version = await history('commit', {id, json, names, assets, info, title: getGUI().projectTitle, picture, merge});
    last = {id: version.id, changes: at, at: Date.now()};
    return version.id;
  };

  const resolve = async (version) => {
    const id = projectId();
    const full = id && await history('resolve', {id, version: String(version)});
    if (!full) throw new LiveError('no-version', `There is no version ${version} of this project.`);
    return {id, version: full};
  };

  const status = () => {
    const {projectChanged, tw} = getGUI();
    return {file: tw.fileHandle ? tw.fileHandle.name : null, unsaved: projectChanged};
  };

  const write = async (handle) => {
    ready();
    identify();
    const at = changes;
    showAlertWithTimeout(store.dispatch, 'saving');
    const data = await vm.saveProjectSb3('uint8array');
    const writable = await handle.createWritable();
    try {
      // The file is replaced only when all of it has arrived.
      for (let i = 0; i < data.length; i += CHUNK) await writable.write(data.slice(i, i + CHUNK));
      await writable.close();
    } catch (error) {
      throw new LiveError('not-saved', `The file could not be written, and is as it was before: ${(error && error.message) || error}`);
    }
    if (changes === at) store.dispatch(setProjectUnchanged());
    showAlertWithTimeout(store.dispatch, 'twSaveToDiskSuccess'); // A version is made when this appears.
    return {...status(), bytes: data.length};
  };

  // However it was saved: with the keyboard, in the menu bar or from here.
  let savedAlert = null;
  store.subscribe(() => {
    const alert = getGUI().alerts.alertsList.find((a) => a.alertId === 'twSaveToDiskSuccess') || null;
    if (alert === savedAlert) return;
    savedAlert = alert;
    // A project that nobody kept a version of, and no agent worked on, has no history.
    if (alert && projectId()) inTurn(() => create({kind: 'saved', saved: true})).catch((error) => console.error('AgentWarp: no version of the saved project', error));
  });

  const load = async (version) => {
    const {dispatch} = store;
    const {storage} = vm.runtime;
    const loadingState = () => getGUI().projectState.loadingState;
    const {json, assets} = await history('read', {id: projectId(), version});
    const helper = {
      load: (type, id, format) => {
        const data = assets[`${id}.${format}`];
        return data ? Promise.resolve(storage.createAsset(type, format, data, id, false)) : null;
      }
    };
    dispatch(openLoadingProject());
    dispatch(requestProjectUpload(loadingState()));
    let done = false;
    restoring = true;
    storage.addHelper(helper, 50);
    try {
      vm.quit();
      await vm.loadProject(json);
      done = true;
    } finally {
      restoring = false;
      storage._helpers = storage._helpers.filter((h) => h.helper !== helper);
      dispatch(onLoadedProject(loadingState(), false, done));
      dispatch(closeLoadingProject());
    }
  };

  /** Put a version in place of what is there, which becomes a version first. The project stays with its file. */
  const goTo = async (version, by) => {
    const kept = await create({kind: 'restore', by});
    const editing = vm.editingTarget && vm.editingTarget.getName();
    try {
      await load(version);
    } catch (error) {
      await load(kept);
      throw new LiveError('no-version', `This version could not be loaded, so the project is as it was: ${error.message || error}`);
    } finally {
      store.dispatch(setProjectChanged());
    }
    last = {id: version, changes, at: Date.now()};
    const target = vm.runtime.targets.find((t) => t.isOriginal && t.getName() === editing);
    if (target) vm.setEditingTarget(target.id);
    setTimeout(() => vm.renderer.draw());
    return kept;
  };

  const findAlternative = async (name) => {
    const {alternatives} = await list();
    const found = alternatives.filter((a) => a.line === name || a.name === name);
    if (found.length !== 1) throw new LiveError('no-alternative', `There ${found.length ? 'are several alternatives' : 'is no alternative'} called ${JSON.stringify(name)}. There are: ${alternatives.map((a) => `${a.name} (${a.line})`).join(', ') || 'none'}`);
    return found[0];
  };

  return {
    list: () => inTurn(list),
    status,
    thumbnail: async (version) => {
      const picture = await history('picture', {id: projectId(), version});
      if (!picture) throw new Error('no picture');
      return URL.createObjectURL(new Blob([picture], {type: 'image/jpeg'}));
    },
    /** Everything that is here now, as a version. */
    checkpoint: () => inTurn(async () => ({id: await create({kind: 'edit', by: 'agent'})})),

    keep: (name, by = 'user') => inTurn(() => create({kind: 'named', name, by})),

    /** Before an agent changes something, unless there is a version of that already. */
    beforeEdit: () => {
      const age = last ? Date.now() - last.at : Infinity;
      const due = !last || (changes !== last.changes && ((changes !== afterAgent && age > 2 * MINUTE) || age > 10 * MINUTE));
      if (!due) return Promise.resolve();
      // Better an edit without a version than no edit.
      return inTurn(() => create({kind: 'edit', by: 'agent'})).catch((error) => console.error('AgentWarp: no version before this edit', error));
    },
    afterEdit: () => { afterAgent = changes; },

    save: () => inTurn(() => {
      const {fileHandle} = getGUI().tw;
      if (!fileHandle) throw new LiveError('no-file', 'This project has no file yet. Ask the user to save it once, and choose where.');
      return write(fileHandle);
    }),

    /** For the user: asks where, if there is no file yet. */
    saveOrAsk: () => inTurn(async () => {
      const {tw, projectTitle} = getGUI();
      if (tw.fileHandle) return write(tw.fileHandle);
      let handle;
      try {
        handle = await showSaveFilePicker({suggestedName: `${projectTitle || 'Project'}.sb3`});
      } catch (error) {
        if (error && error.name === 'AbortError') return null;
        throw error;
      }
      const result = await write(handle);
      store.dispatch(setFileHandle(handle));
      store.dispatch(setProjectTitle(handle.name.replace(/\.sb3$/i, '').slice(0, 100)));
      return result;
    }),

    /** Go back to a version. */
    restore: (id, by = 'user') => inTurn(async () => {
      const {version} = await resolve(id);
      return {version, kept: await goTo(version, by)};
    }),

    /** A version as a file, to read or compare it. */
    file: (id) => inTurn(async () => ({file: await history('export', await resolve(id))})),

    /** Begin an alternative with what is here now, in a window of its own. */
    begin: (name, inFront = false) => inTurn(async () => {
      const version = await create({kind: 'edit', by: 'agent'});
      return {name, ...await history('fork', {id: projectId(), version, name, inFront})};
    }),

    show: (line) => history('show', {id: projectId(), line}),

    /**
     * Take an alternative over. If nothing was changed here since it began, this is it. Otherwise what
     * differs on both sides is for the agent to put together, and then to finish().
     */
    adopt: (name, by = 'user') => inTurn(async () => {
      const id = projectId();
      const {line, here} = await findAlternative(name);
      if (here) throw new LiveError('bad-alternative', 'This window shows the alternative itself. Take it over in the window of the project.');
      const sides = await history('sides', {id, line});
      const mine = await create({kind: 'edit', by});
      if (!await history('same', {id, a: mine, b: sides.base})) {
        return {adopted: false, name: sides.name, before: await history('export', {id, version: sides.base}), after: await history('export', {id, version: sides.tip})};
      }
      await goTo(sides.tip, by);
      await create({kind: 'adopted', name: sides.name, by}, {merge: sides.tip});
      await history('adopted', {id, line});
      return {adopted: true, name: sides.name, kept: mine};
    }),

    finish: (name, by = 'agent') => inTurn(async () => {
      const id = projectId();
      const {line, tip, name: full} = await findAlternative(name);
      const version = await create({kind: 'adopted', name: full, by}, {merge: tip});
      await history('adopted', {id, line});
      return {name: full, version};
    }),

    putAway: (name) => inTurn(async () => {
      const {line, name: full} = await findAlternative(name);
      await history('away', {id: projectId(), line});
      return {name: full};
    })
  };
};
