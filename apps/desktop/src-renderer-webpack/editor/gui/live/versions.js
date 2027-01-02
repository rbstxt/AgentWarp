// AgentWarp: earlier versions of the open project, and saving it to its file.
//
// Versions are TurboWarp's restore points, which share costumes and sounds between them. What is
// added here is why each one was made, and more of them: before an agent starts changing things,
// after every save, and before going back to another version. So going back never loses anything.
// TurboWarp keeps those with a name until the user deletes them, and thins out the others.
import RestorePointAPI from 'scratch-gui/src/lib/tw-restore-point-api';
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

/** TurboWarp leaves fields it does not know alone. */
const describe = (id, info) => new Promise((resolve, reject) => {
  const request = indexedDB.open('TW_RestorePoints', 2);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const transaction = db.transaction(['meta'], 'readwrite');
    const store = transaction.objectStore('meta');
    const get = store.get(id);
    get.onsuccess = () => {
      if (get.result) store.put({...get.result, agentwarp: {...get.result.agentwarp, ...info}}, id);
    };
    transaction.oncomplete = () => {
      db.close();
      resolve();
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error);
    };
  };
});

export default (store) => {
  const getGUI = () => store.getState().scratchGui;
  const {vm} = getGUI();
  /** Counts changes, to tell whether a version still has everything. */
  let changes = 0;
  let afterAgent = 0;
  /** @type {{id: number, changes: number, at: number}|null} The newest version made of this project here. */
  let last = null;
  /** Versions made here belong to this project also after it was saved under another name. */
  const made = new Set();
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
    if (!restoring) made.clear();
  });

  const list = async () => {
    const title = getGUI().projectTitle;
    const {restorePoints} = await RestorePointAPI.getAllRestorePoints();
    const own = restorePoints.filter((p) => p.title === title || made.has(p.id));
    return {
      others: restorePoints.length - own.length,
      versions: own.map(({id, created, type, agentwarp = {}}) => ({
        id, created, kind: agentwarp.kind || (type === RestorePointAPI.TYPE_MANUAL ? 'named' : 'auto'), name: agentwarp.name || '',
        by: agentwarp.by || 'user', saved: !!agentwarp.saved, current: !!last && last.id === id && last.changes === changes
      }))
    };
  };

  const ready = () => {
    if (!getIsShowingProject(getGUI().projectState.loadingState)) throw new LiveError('busy', 'A project is being loaded right now. Try again in a moment.');
  };

  /** @returns {Promise<number>} the id of a version that has everything there is now */
  const create = async (info, {prune = true} = {}) => {
    ready();
    // Nothing new since: that one does, unless this is to be a version with a name.
    if (last && last.changes === changes && info.kind !== 'named') {
      if (info.saved) await describe(last.id, {saved: true});
      return last.id;
    }
    const at = changes;
    const type = info.kind === 'named' ? RestorePointAPI.TYPE_MANUAL : RestorePointAPI.TYPE_AUTOMATIC;
    const before = new Set((await RestorePointAPI.getAllRestorePoints()).restorePoints.map((p) => p.id));
    await RestorePointAPI.createRestorePoint(vm, getGUI().projectTitle, type);
    const version = (await RestorePointAPI.getAllRestorePoints()).restorePoints.filter((p) => !before.has(p.id) && p.type === type).pop();
    if (!version) throw new LiveError('no-version', 'The version could not be stored.');
    made.add(version.id);
    await describe(version.id, info);
    last = {id: version.id, changes: at, at: Date.now()};
    if (prune) await RestorePointAPI.removeExtraneousRestorePoints();
    return version.id;
  };

  const status = () => {
    const {projectChanged, tw} = getGUI();
    return {file: tw.fileHandle ? tw.fileHandle.name : null, unsaved: projectChanged};
  };

  const write = async (handle) => {
    ready();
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
    if (alert) inTurn(() => create({kind: 'saved', saved: true})).catch((error) => console.error('AgentWarp: no version of the saved project', error));
  });

  const load = async (id) => {
    const {dispatch} = store;
    const loadingState = () => getGUI().projectState.loadingState;
    dispatch(openLoadingProject());
    dispatch(requestProjectUpload(loadingState()));
    let done = false;
    restoring = true;
    try {
      await RestorePointAPI.loadRestorePoint(vm, id);
      done = true;
    } finally {
      restoring = false;
      dispatch(onLoadedProject(loadingState(), false, done));
      dispatch(closeLoadingProject());
    }
  };

  return {
    list: () => inTurn(list),
    status,
    thumbnail: (id) => RestorePointAPI.getThumbnail(id),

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

    /** Go back to a version. What is there now becomes a version first. The project stays with its file. */
    restore: (id, by = 'user') => inTurn(async () => {
      const {versions} = await list();
      const version = versions.find((v) => v.id === id);
      if (!version) throw new LiveError('no-version', `There is no version ${id} of this project.`);
      // Not thinned out before the one that was asked for has been loaded.
      const kept = await create({kind: 'restore', by}, {prune: false});
      const editing = vm.editingTarget && vm.editingTarget.getName();
      try {
        await load(id);
      } catch (error) {
        await load(kept);
        throw new LiveError('no-version', `This version could not be loaded, so the project is as it was: ${error.message || error}`);
      } finally {
        store.dispatch(setProjectChanged());
      }
      last = {id, changes, at: Date.now()};
      const target = vm.runtime.targets.find((t) => t.isOriginal && t.getName() === editing);
      if (target) vm.setEditingTarget(target.id);
      setTimeout(() => vm.renderer.draw());
      await RestorePointAPI.removeExtraneousRestorePoints();
      return {version, kept};
    })
  };
};
