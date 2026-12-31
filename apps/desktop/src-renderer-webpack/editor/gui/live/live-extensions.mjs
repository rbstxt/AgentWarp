// AgentWarp live editing: extensions.
//
// Extensions run code, so the user decides: everything goes through the same question TurboWarp asks
// when a project wants to load an extension. Only TurboWarp's own gallery and the built-in ones load
// without it, as they do for the user.
import {LiveError, has, wait} from './live-util.mjs';

const GALLERY = 'https://extensions.turbowarp.org/';
/** Agents give up on a call after 30 seconds; the user may need longer to answer. */
const LONGEST_WAIT = 20000;
const MAX_CODE = 5e6;

const KIND_OF_SHADOW = {
  math_number: 'number', math_angle: 'angle', text: 'text', colour_picker: 'color', matrix: 'matrix', note: 'note', looks_costume: 'costume', sound_sounds_menu: 'sound'
};
const SHAPES = {command: 'stack', reporter: 'reporter', Boolean: 'boolean', hat: 'hat', event: 'hat', conditional: 'c', loop: 'c'};

const plain = (text) => (Array.isArray(text) ? text.map(plain).join(' … ') : String(text && typeof text === 'object' ? text.default || text.id : text));
const unescape = (text) => text.replace(/&(lt|gt|amp|apos|quot);/g, (_, name) => ({lt: '<', gt: '>', amp: '&', apos: "'", quot: '"'}[name]));

/** A block of an extension, described the way the block catalog (packages/core/catalog) describes blocks. */
const describeBlock = (category, {info, json, xml}) => {
  if (!info || !json || !has(SHAPES, info.blockType) || info.isDynamic) return null;
  const spec = {opcode: json.type, category: category.id, extension: category.id, shape: SHAPES[info.blockType], text: {en: plain(info.text)}, args: [], inputs: [], fields: []};
  if (info.isTerminal && spec.shape === 'stack') spec.shape = 'cap';
  if (info.branchCount > 1) spec.shape = 'c2';
  const shadows = {};
  for (const [, name, type, , field, value] of String(xml).matchAll(/<value name="([^"]*)"><shadow type="([^"]*)">(<field name="([^"]*)">([^<]*)<\/field>)?/g)) {
    shadows[unescape(name)] = {type: unescape(type), field: field && unescape(field), value: value && unescape(value)};
  }
  for (let line = 0; json[`message${line}`] !== undefined; line++) {
    for (const arg of json[`args${line}`] || []) {
      if (arg.type === 'field_dropdown') {
        spec.fields.push({name: arg.name, kind: 'dropdown', ...(Array.isArray(arg.options) ? {options: arg.options.map(([a, b]) => [plain(a), String(b)])} : {dynamic: 'other'})});
        spec.args.push({kind: 'field', field: arg.name});
      } else if (arg.type === 'input_statement') {
        spec.inputs.push({name: arg.name, kind: 'stack'});
        spec.args.push({kind: 'input', input: arg.name});
      } else if (arg.type === 'input_value') {
        const shadow = shadows[arg.name];
        let kind = 'any';
        if (arg.check === 'Boolean') kind = 'boolean';
        else if (shadow && has(KIND_OF_SHADOW, shadow.type)) kind = KIND_OF_SHADOW[shadow.type];
        else if (shadow && shadow.type.startsWith(`${category.id}_menu_`)) kind = 'menu';
        spec.inputs.push({
          name: arg.name, kind,
          ...(shadow ? {shadowOpcode: shadow.type, ...(shadow.field ? {shadowField: shadow.field} : {}), ...(shadow.value === undefined ? {} : {default: shadow.value})} : {})
        });
        spec.args.push({kind: 'input', input: arg.name});
      }
    }
  }
  return spec;
};

const describeMenu = (category, {json}) => {
  const [field] = json.args0;
  return {
    opcode: json.type, category: category.id, extension: category.id, shape: 'menu', isShadowOnly: true, text: {en: '%1'},
    args: [{kind: 'field', field: field.name}], inputs: [],
    fields: [{name: field.name, kind: 'dropdown', ...(Array.isArray(field.options) ? {options: field.options.map(([a, b]) => [plain(a), String(b)])} : {dynamic: 'other'})}]
  };
};

export const extensionMethods = {
  /** Blocks of the loaded extensions that are not part of TurboWarp itself. */
  _extensionBlocks () {
    const {runtime, extensionManager} = this.vm;
    return runtime._blockInfo.filter((c) => extensionManager.isExtensionLoaded(c.id) && !extensionManager.isBuiltinExtension(c.id))
      .flatMap((c) => [...c.menus.map((menu) => describeMenu(c, menu)), ...c.blocks.map((block) => describeBlock(c, block)).filter(Boolean)]);
  },

  _describeExtension (id) {
    const {runtime, extensionManager} = this.vm;
    const category = runtime._blockInfo.find((c) => c.id === id);
    const url = extensionManager.getExtensionURLs()[id];
    return {
      id,
      name: category ? plain(category.name) : id,
      ...(extensionManager.isBuiltinExtension(id) ? {builtIn: true} : {}),
      ...(url ? {url: url.startsWith('data:') ? 'custom code' : url} : {})
    };
  },

  async _gallery () {
    if (!this.gallery) {
      const response = await fetch(`${GALLERY}generated-metadata/extensions-v0.json`);
      if (!response.ok) throw new LiveError('no-gallery', `TurboWarp's extension gallery did not answer (HTTP ${response.status}).`);
      this.gallery = (await response.json()).extensions;
    }
    return this.gallery;
  },

  async extensions ({search} = {}) {
    const {extensionManager} = this.vm;
    const result = {
      session: this.session,
      loaded: [...extensionManager._loadedExtensions.keys()].map((id) => this._describeExtension(id)),
      builtIn: Object.keys(extensionManager.builtinExtensions)
    };
    if (search === undefined) return result;
    const words = String(search).toLowerCase().split(/\s+/).filter(Boolean);
    const found = (await this._gallery()).filter((e) => {
      const text = [e.id, e.slug, e.name, e.description, ...Object.values(e.nameTranslations || {}), ...Object.values(e.descriptionTranslations || {})].join(' ').toLowerCase();
      return words.every((word) => text.includes(word));
    });
    return {...result, found: found.slice(0, 20).map(({id, name, description, slug}) => ({id, name, description, url: `${GALLERY}${slug}.js`})), more: Math.max(0, found.length - 20)};
  },

  /** An id or address as what the extension manager loads. */
  async _resolveExtension (extension) {
    const {extensionManager} = this.vm;
    if (extensionManager.isBuiltinExtension(extension)) return extension;
    if (/^https?:\/\//i.test(extension)) {
      let url;
      try {
        url = new URL(extension);
      } catch (e) {
        throw new LiveError('bad-extension', 'This is not a valid address.');
      }
      // TurboWarp trusts this address without asking, for people who work on extensions.
      if (url.host === 'localhost:8000') throw new LiveError('bad-extension', 'Pass an extension from this computer as a file instead.');
      return url.href;
    }
    const loaded = extensionManager.getExtensionURLs()[extension];
    if (loaded) return loaded;
    const wanted = String(extension).toLowerCase();
    const found = (await this._gallery()).find((e) => [e.id, e.slug, e.name].some((name) => String(name).toLowerCase() === wanted));
    const near = found ? [] : (await this._gallery()).filter((e) => `${e.id} ${e.slug} ${e.name}`.toLowerCase().includes(wanted)).slice(0, 5);
    if (near.length) throw new LiveError('bad-extension', `There is no extension called ${JSON.stringify(extension)}. Did you mean ${near.map((e) => `${e.name} (${e.id})`).join(', ')}?`);
    if (!found) throw new LiveError('bad-extension', `There is no extension called ${JSON.stringify(extension)}. Search for it with extensions, or give its https address or a file.`);
    return `${GALLERY}${found.slug}.js`;
  },

  async loadExtension ({extension, code, update}) {
    if (code !== undefined && (typeof code !== 'string' || !code.trim() || code.length > MAX_CODE)) throw new LiveError('bad-extension', 'The file has no extension code, or too much of it.');
    const url = code === undefined ? await this._resolveExtension(String(extension)) : `data:application/javascript,${encodeURIComponent(code)}`;
    let job = this.extensionLoad;
    if (job && !job.done && job.url !== url && job.asking) {
      throw new LiveError('busy', 'The user is still being asked about another extension.');
    }
    if (!job || job.url !== url) {
      await this._untilIdle();
      job = {url, done: false, asking: true};
      this.extensionLoad = job;
      job.promise = this._loadExtension(url, update === true || code !== undefined, job)
        .then((result) => { job.result = result; }, (error) => { job.error = error; })
        .then(() => { job.done = true; });
    }
    await Promise.race([job.promise, wait(LONGEST_WAIT)]);
    if (!job.done) return {session: this.session, waiting: job.asking ? 'permission' : 'loading'};
    this.extensionLoad = null;
    if (job.error) throw job.error;
    return {session: this.session, ...job.result, blocks: this._extensionBlocks().filter((b) => b.shape !== 'menu' && b.extension === job.result.id)};
  },

  async _loadExtension (url, replace, job) {
    const {vm, session} = this;
    const {extensionManager: manager, runtime} = vm;
    if (manager.isBuiltinExtension(url)) {
      const isLoaded = manager.isExtensionLoaded(url);
      if (!isLoaded) await manager.loadExtensionURL(url);
      return {...this._describeExtension(url), status: isLoaded ? 'already' : 'added'};
    }
    const idOf = () => Object.keys(manager.getExtensionURLs()).find((id) => manager.getExtensionURLs()[id] === url);
    if (!replace && manager.isExtensionURLLoaded(url)) return {...this._describeExtension(idOf()), status: 'already'};

    if (!await manager.securityManager.canLoadExtensionFromProject(url)) throw new LiveError('denied', 'The user did not allow this extension. Nothing was changed.');
    job.asking = false;
    if (this.session !== session) throw new LiveError('project-changed', 'Another project was opened in the meantime.');

    const services = new Map(manager._loadedExtensions);
    const opcodes = (id) => runtime._blockInfo.filter((c) => c.id === id).flatMap((c) => c.blocks.filter((b) => b.json).map((b) => b.json.type));
    const before = new Map([...services.keys()].map((id) => [id, opcodes(id)]));
    // The manager loads an address only once. It has to forget this one to load it again.
    const slots = Object.keys(manager.workerURLs).filter((slot) => manager.workerURLs[slot] === url);
    for (const slot of slots) delete manager.workerURLs[slot];
    if (slots.length && url.startsWith('http')) {
      // Past the browser's cache. If this fails, loading it below says why.
      await fetch(url, {cache: 'reload'}).catch(() => {});
    }
    let ids = [];
    try {
      await manager.loadExtensionURL(url);
      // Sandboxed extensions register themselves a moment later.
      for (let i = 0; i < 100 && !ids.length; i++) {
        ids = [...manager._loadedExtensions].filter(([id, service]) => services.get(id) !== service && runtime._blockInfo.some((c) => c.id === id)).map(([id]) => id);
        if (!ids.length) await wait(50);
      }
      if (!ids.length) throw new Error('it did not register any extension');
    } catch (error) {
      for (const slot of slots) manager.workerURLs[slot] = url;
      throw new LiveError('bad-extension', `The extension could not be loaded: ${error && error.message ? error.message : error}`);
    }

    const missing = [];
    for (const id of ids) {
      if (!services.has(id)) continue;
      // Its blocks were added a second time. Keep the new ones, in the old place in the palette.
      const newest = runtime._blockInfo.filter((c) => c.id === id).pop();
      const place = runtime._blockInfo.findIndex((c) => c.id === id);
      const rest = runtime._blockInfo.filter((c) => c.id !== id);
      rest.splice(place, 0, newest);
      runtime._blockInfo = rest;
      runtime.emit('BLOCKSINFO_UPDATE', newest);
      const now = new Set(opcodes(id));
      const old = new Set(before.get(id));
      const uses = (target, set) => Object.values(target.blocks._blocks).filter((b) => set.has(b.opcode)).map((b) => b.opcode);
      const gone = new Set([...old].filter((opcode) => !now.has(opcode)));
      for (const target of this._originals()) for (const opcode of new Set(uses(target, gone))) missing.push({sprite: target.getName(), opcode});
      // Blocks on the screen were drawn from the old description.
      if (vm.editingTarget && uses(vm.editingTarget, old).length) this._reloadWorkspace();
    }
    runtime.emitProjectChanged();
    return {...this._describeExtension(ids[0]), status: services.has(ids[0]) ? 'updated' : 'added', ...(missing.length ? {missing} : {})};
  }
};
