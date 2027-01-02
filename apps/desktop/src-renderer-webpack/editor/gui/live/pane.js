// AgentWarp: T3 Code in the editor. There is one T3, and it can be in one of four places:
//  - under the stage, where "Sprites / T3" tabs switch the whole area
//  - in place of the code area, with a "T3 Code" tab next to Code, Costumes and Sounds. The stage and
//    the sprites stay next to it
//  - in place of the block palette, left of the code. The border between them can be dragged
//  - large, over everything below the menu bar
//
// The stage above and the width of the code area are never touched. T3 Code is a native view the
// main process owns (src-main/t3-view.js); this file only reports where it goes and whether it is
// showing. Switching to the sprites hides that view without unloading it, so the conversation,
// the unsent draft and running tasks are still there when it comes back.
//
// The code tab and large T3 only lie over the editor, which stays as it is, in its size. Next to the
// code, the workspace is moved so far to the right that its palette is out of sight behind T3, and
// starts where T3 ends.
import styles from './pane.css';
import {finder} from '../fast/find.mjs';

const findTabs = finder('gui_tab-list');
const findBlocks = finder('gui_blocks-wrapper');
const findExtensions = finder('gui_extension-button-container');
const findWrapper = finder('gui_target-wrapper');
const findDropDown = finder('blocklyDropDownDiv');
const findWidget = finder('blocklyWidgetDiv');

const STORAGE_KEY = 'agentwarp:pane';
const LEFT_KEY = 'agentwarp:left';
const LEFT_WIDTH_KEY = 'agentwarp:left-width';
const LEFT_WIDTH = 380;
const MIN_LEFT_WIDTH = 240;
/** What always stays of the code. */
const MIN_CODE_WIDTH = 160;
/** Keys that would change blocks hidden behind T3. */
const EDITING_KEYS = new Set(['delete', 'backspace']);
const EDITING_SHORTCUTS = new Set(['z', 'y', 'x', 'c', 'v']);
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" aria-hidden="true"><path fill="currentColor" d="M5 3.5h10A2.5 2.5 0 0 1 17.5 6v5.5A2.5 2.5 0 0 1 15 14h-4.2l-3.6 2.9a.6.6 0 0 1-1-.5V14H5a2.5 2.5 0 0 1-2.5-2.5V6A2.5 2.5 0 0 1 5 3.5Z"/></svg>';

const STRINGS = {
  ja: {
    sprites: 'スプライト',
    t3: 'T3',
    blocks: 'ブロックパレット',
    toT3: 'ブロックパレットの場所に T3 Code を表示',
    divider: 'T3 Code の幅（ダブルクリックで元の幅）',
    trash: 'ここで離すとブロックを削除',
    undo: (n) => `↶ AIの編集 (${n})`,
    undoTitle: 'エージェントの最後の編集だけを元に戻します。自分の編集はそのまま残ります。',
    versions: '履歴',
    versionsTitle: 'ファイルへの保存と、前の版に戻す',
    menu: 'T3 の接続と設定',
    expand: 'T3 を大きく表示',
    shrink: '元の大きさに戻す'
  },
  en: {
    sprites: 'Sprites',
    t3: 'T3',
    blocks: 'Block palette',
    toT3: 'Show T3 Code in place of the block palette',
    divider: 'Width of T3 Code (double-click to reset)',
    trash: 'Drop here to delete',
    undo: (n) => `↶ AI edits (${n})`,
    undoTitle: "Undo only the agent's last edit. Your own edits stay.",
    versions: 'History',
    versionsTitle: 'Save to the file, or go back to an earlier version',
    menu: 'T3 connection and settings',
    expand: 'Make T3 large',
    shrink: 'Back to the normal size'
  }
};

const remember = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch (e) {
    // only remembered for this window then
  }
};

export default ({getLocale, isRtl, getWorkspace, resizeWorkspace, onUndo, onVersions}) => {
  let tab = 't3';
  /** T3 is in place of the block palette. */
  let left = false;
  let leftWidth = LEFT_WIDTH;
  try {
    if (localStorage.getItem(STORAGE_KEY) === 'sprites') tab = 'sprites';
    left = localStorage.getItem(LEFT_KEY) === 't3';
    leftWidth = Number(localStorage.getItem(LEFT_WIDTH_KEY)) || LEFT_WIDTH;
  } catch (e) {
    // use the default
  }
  let expanded = false;
  /** T3 is in place of the code area. */
  let main = false;
  let edits = 0;
  let lastLayout = '';

  const bar = document.createElement('div');
  bar.className = styles.bar;
  bar.setAttribute('role', 'tablist');
  const button = (onClick) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.addEventListener('click', onClick);
    return element;
  };
  const tabs = {
    sprites: button(() => select('sprites')),
    t3: button(() => select('t3'))
  };
  for (const name of Object.keys(tabs)) {
    tabs[name].setAttribute('role', 'tab');
    tabs[name].dataset.agentwarpTab = name;
  }
  const spacer = document.createElement('div');
  spacer.className = styles.spacer;
  const undo = button(onUndo);
  undo.className = styles.action;
  undo.dataset.agentwarpUndo = '';
  const versions = button(onVersions);
  versions.className = styles.action;
  versions.dataset.agentwarpHistory = '';
  const size = button(() => {
    expanded = !expanded;
    if (expanded && !left && !main) select('t3');
    render();
    update();
  });
  size.className = styles.action;
  size.dataset.agentwarpExpand = '';
  const menu = button(() => AgentWarpDesktop.t3Menu());
  menu.className = styles.action;
  menu.textContent = '⋯';
  bar.append(tabs.sprites, tabs.t3, spacer, undo, versions, size, menu);

  const host = document.createElement('div');
  host.className = styles.host;
  host.dataset.agentwarpHost = '';
  host.textContent = 'T3 Code';

  /** Holds the tabs and T3 while T3 is large. */
  const cover = document.createElement('div');
  cover.className = styles.cover;
  cover.dataset.agentwarpCover = '';

  /** Lies over the code area, below the tabs, while the T3 Code tab is chosen. */
  const area = document.createElement('div');
  area.className = styles.area;
  area.dataset.agentwarpArea = '';

  /** Lies where the block palette was. */
  const panel = document.createElement('div');
  panel.className = styles.left;
  panel.dataset.agentwarpLeft = '';
  const panelBar = document.createElement('div');
  panelBar.className = styles.bar;
  panelBar.setAttribute('role', 'tablist');
  const toBlocks = button(() => setLeft(false));
  toBlocks.dataset.agentwarpToBlocks = '';
  toBlocks.setAttribute('role', 'tab');
  toBlocks.setAttribute('aria-selected', 'false');
  const panelT3 = button(() => {});
  panelT3.textContent = 'T3 Code';
  panelT3.setAttribute('role', 'tab');
  panelT3.setAttribute('aria-selected', 'true');
  panelBar.append(toBlocks, panelT3);
  const trash = document.createElement('div');
  trash.className = styles.trash;
  const divider = document.createElement('div');
  divider.className = styles.divider;
  divider.dataset.agentwarpDivider = '';
  divider.tabIndex = 0;
  divider.setAttribute('role', 'separator');
  divider.setAttribute('aria-orientation', 'vertical');
  panel.append(panelBar, trash, divider);

  /** Below the block categories: brings T3 there. */
  const toT3 = button(() => setLeft(true));
  toT3.className = styles.toT3;
  toT3.dataset.agentwarpToT3 = '';
  toT3.innerHTML = `${ICON}<span>T3 Code</span>`;

  const setLeft = (value) => {
    left = value;
    main = false;
    expanded = false;
    // There is one T3: the sprites come back below the stage.
    if (left) {
      tab = 'sprites';
      remember(STORAGE_KEY, tab);
    }
    remember(LEFT_KEY, left ? 't3' : 'blocks');
    render();
    update();
  };

  const setLeftWidth = (width) => {
    leftWidth = Math.round(width);
    update();
  };
  const saveLeftWidth = () => {
    // The code may have left less room than was asked for.
    leftWidth = panel.offsetWidth || leftWidth;
    remember(LEFT_WIDTH_KEY, String(leftWidth));
  };
  let grab = null;
  let pointerX = 0;
  let frame = 0;
  // The pointer stays with the divider, also where the native view is.
  divider.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    divider.setPointerCapture(event.pointerId);
    grab = panel.offsetWidth - event.clientX;
    divider.classList.add(styles.dragging);
  });
  divider.addEventListener('pointermove', (event) => {
    if (grab === null) return;
    pointerX = event.clientX;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (grab !== null) setLeftWidth(Math.max(MIN_LEFT_WIDTH, pointerX + grab));
    });
  });
  const release = (event) => {
    if (grab === null) return;
    if (event.type === 'pointerup') setLeftWidth(Math.max(MIN_LEFT_WIDTH, event.clientX + grab));
    grab = null;
    divider.classList.remove(styles.dragging);
    saveLeftWidth();
  };
  divider.addEventListener('pointerup', release);
  divider.addEventListener('lostpointercapture', release);
  divider.addEventListener('dblclick', () => {
    setLeftWidth(LEFT_WIDTH);
    saveLeftWidth();
  });
  divider.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    event.stopPropagation();
    setLeftWidth(Math.max(MIN_LEFT_WIDTH, panel.offsetWidth + (event.key === 'ArrowLeft' ? -20 : 20)));
    saveLeftWidth();
  });

  /** The tab next to Code, Costumes and Sounds. React knows nothing about it, like tabs of addons. */
  const mainTab = document.createElement('li');
  mainTab.setAttribute('role', 'tab');
  mainTab.tabIndex = 0;
  mainTab.dataset.agentwarpMainTab = '';
  mainTab.innerHTML = `${ICON}<span>T3 Code</span>`;
  mainTab.addEventListener('click', (event) => {
    event.stopPropagation(); // react-tabs would look for its own tab here
    setMain(true);
  });
  mainTab.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    event.stopPropagation();
    setMain(true);
  });

  const setMain = (value) => {
    if (main === value && !expanded) return;
    main = value;
    expanded = false;
    render();
    update();
  };

  /** Where T3 is now, or null while it is hidden. */
  const place = () => {
    if (expanded) return 'cover';
    if (main) return 'area';
    if (left && !isRtl()) return 'left';
    return tab === 't3' ? 'pane' : null;
  };

  /** Keep the tab in the list, looking like the ones around it. */
  const placeMainTab = () => {
    const list = findTabs();
    if (!list || list.children.length < 3) return null;
    if (mainTab.parentNode !== list) {
      list.insertBefore(mainTab, list.children[3] || null);
      // Any other tab brings the editor back, also the one that is still chosen underneath.
      if (!list.dataset.agentwarpTabs) {
        list.dataset.agentwarpTabs = '';
        list.addEventListener('click', (event) => {
          const other = event.target.closest('li');
          if (other && other !== mainTab && list.contains(other)) setMain(false);
        }, true);
      }
    }
    const isSelected = (name) => /selected/.test(name);
    const siblings = [...list.children].filter((e) => e !== mainTab && e.tagName === 'LI');
    const names = new Set(siblings[0].classList);
    for (const sibling of siblings) for (const name of sibling.classList) if (isSelected(name)) names.add(name);
    const className = [...names].filter((name) => main || !isSelected(name)).join(' ');
    if (mainTab.className !== className) mainTab.className = className;
    mainTab.setAttribute('aria-selected', String(main));
    list.classList.toggle('aw-main', main);
    return list;
  };

  const render = () => {
    const strings = String(getLocale()).startsWith('ja') ? STRINGS.ja : STRINGS.en;
    for (const name of Object.keys(tabs)) {
      tabs[name].textContent = strings[name];
      tabs[name].setAttribute('aria-selected', String((['area', 'left'].includes(place()) ? 'sprites' : tab) === name));
    }
    undo.hidden = edits === 0;
    undo.textContent = strings.undo(edits);
    undo.title = strings.undoTitle;
    versions.textContent = strings.versions;
    versions.title = strings.versionsTitle;
    size.textContent = expanded ? '⤡' : '⤢';
    size.title = expanded ? strings.shrink : strings.expand;
    size.setAttribute('aria-label', size.title);
    size.setAttribute('aria-pressed', String(expanded));
    toBlocks.textContent = strings.blocks;
    toT3.title = strings.toT3;
    divider.title = strings.divider;
    divider.setAttribute('aria-label', strings.divider);
    trash.textContent = strings.trash;
    menu.title = strings.menu;
    menu.setAttribute('aria-label', strings.menu);
  };

  const select = (name) => {
    tab = name;
    if (name === 't3') {
      if (!expanded) {
        // T3 moves down here
        main = false;
        left = false;
        remember(LEFT_KEY, 'blocks');
      }
    } else if (expanded) {
      expanded = false;
      main = false;
    }
    remember(STORAGE_KEY, name);
    render();
    update();
  };

  /** A native view covers everything, so step aside for modals, menus and the full screen stage. */
  const isCovered = (rect) => {
    // Menus of blocks open next to the block, anywhere.
    for (const element of [findDropDown(), findWidget()]) {
      if (!element) continue;
      const other = element.getBoundingClientRect();
      if (
        other.width > 0 && other.height > 0 && getComputedStyle(element).visibility !== 'hidden' &&
        other.left < rect.right && other.right > rect.left && other.top < rect.bottom && other.bottom > rect.top
      ) return true;
    }
    const isOther = (x, y) => {
      const element = document.elementFromPoint(x, y);
      return element !== null && element !== host;
    };
    const xs = [rect.left + 4, rect.left + (rect.width / 2), rect.right - 4];
    const ys = [rect.top + 4, rect.top + (rect.height / 2), rect.bottom - 4];
    if (xs.some((x) => ys.some((y) => isOther(x, y)))) return true;
    // Menus of the menu bar hang into T3 from above when it is large, and are narrower than the steps so far.
    for (let x = rect.left + 4; (expanded || main || left) && x < rect.right; x += 60) if (isOther(x, rect.top + 4)) return true;
    return false;
  };

  /** A block or comment is being dragged over T3 on the left, where the palette would delete it. */
  let trashing = false;
  const isDraggingBlock = () => {
    const workspace = getWorkspace();
    const gesture = workspace && workspace.currentGesture_;
    return !!gesture && !!(gesture.isDraggingBlock_ || gesture.isDraggingBubble_);
  };
  /** The palette is out of sight, so what counts as dropping on it is dropping on T3. */
  const adoptDeleteArea = (workspace) => {
    if (workspace.agentwarpDeleteArea) return;
    workspace.agentwarpDeleteArea = true;
    const original = workspace.isDeleteArea;
    workspace.isDeleteArea = function (event) {
      if (place() !== 'left' || !panel.isConnected) return original.call(this, event);
      // Blockly.DELETE_AREA_TOOLBOX and DELETE_AREA_NONE
      return event.clientX < panel.getBoundingClientRect().right ? 2 : null;
    };
  };

  let lastShift = '';
  /** Put T3 or the button that brings it where the palette is. */
  const placeLeft = (where) => {
    const blocks = findBlocks();
    const workspace = getWorkspace();
    const {body} = document;
    const rtl = isRtl();
    if (blocks && !rtl) {
      const extensions = findExtensions();
      if (toT3.parentNode !== blocks) blocks.appendChild(toT3);
      if (extensions && extensions.offsetHeight) body.style.setProperty('--aw-extensions', `${extensions.offsetHeight}px`);
    } else {
      toT3.remove();
    }
    body.classList.toggle('aw-to-t3', !!blocks && !rtl);
    // Behind the T3 Code tab and large T3, the code stays where it is.
    const on = !!blocks && !!workspace && left && !rtl;
    body.classList.toggle('aw-t3-left', on);
    if (!on) panel.remove();
    else if (panel.parentNode !== blocks) blocks.appendChild(panel);
    trashing = on && where === 'left' && trashing && isDraggingBlock();
    body.classList.toggle('aw-t3-trash', trashing);
    // Hidden behind another tab of the editor, there is nothing to measure. This runs again after that.
    if (!workspace || !blocks || !blocks.offsetWidth || !blocks.contains(workspace.getParentSvg())) return;
    adoptDeleteArea(workspace);
    let shift = '';
    if (on) {
      const palette = workspace.toolbox_ ? workspace.toolbox_.getWidth() : 0;
      const width = Math.max(MIN_LEFT_WIDTH, Math.min(leftWidth, blocks.offsetWidth - MIN_CODE_WIDTH));
      body.style.setProperty('--aw-left', `${width}px`);
      body.style.setProperty('--aw-palette', `${palette}px`);
      shift = `${width} ${palette}`;
    }
    if (shift === lastShift) return;
    lastShift = shift;
    resizeWorkspace(workspace);
  };

  const update = () => {
    const wrapper = findWrapper();
    const list = wrapper && placeMainTab();
    if (main && !list) main = false;
    const where = place();
    if (wrapper) placeLeft(where);
    else lastShift = '';
    if (wrapper) {
      const barParent = expanded ? cover : wrapper;
      const hostParent = where === 'area' ? area : where === 'left' && panel.isConnected ? panel : barParent;
      if (where === 'area') {
        const top = `${list.offsetTop + list.offsetHeight}px`;
        if (area.style.top !== top) area.style.top = top;
        if (area.parentNode !== list.parentNode) list.parentNode.appendChild(area);
      } else {
        area.remove();
      }
      if (bar.parentNode !== barParent || host.parentNode !== hostParent) {
        // T3 itself is not in this page, so moving its box around loads nothing again.
        barParent.insertBefore(bar, barParent.firstChild);
        hostParent.appendChild(host);
        if (expanded) document.body.appendChild(cover);
        else cover.remove();
        observer.disconnect();
        observer.observe(host);
        observer.observe(wrapper);
      }
      // React may rewrite the class when it re-renders the wrapper.
      wrapper.classList.add('aw-pane');
      wrapper.classList.toggle('aw-t3', where === 'pane' || where === 'cover');
    }
    // The full screen stage and the player have no pane.
    cover.hidden = !wrapper;
    document.body.classList.toggle('aw-t3-open', !!wrapper && where === 'pane');
    let layout = {visible: false};
    if (wrapper && where && !trashing) {
      const rect = host.getBoundingClientRect();
      if (rect.width >= 80 && rect.height >= 80 && !isCovered(rect)) {
        layout = {
          visible: true,
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
          wide: where === 'cover' || where === 'area',
          leading: where === 'left',
          // What this was measured in: the window may have another size by the time this arrives.
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight
        };
      }
    }
    const key = JSON.stringify(layout);
    if (key === lastLayout) return;
    lastLayout = key;
    AgentWarpDesktop.t3Layout(layout);
  };

  const observer = new ResizeObserver(() => update());
  window.addEventListener('resize', update);
  // The blocks behind T3 are still there: do not let the keyboard change them unseen.
  window.addEventListener('keydown', (event) => {
    if (!main && !expanded) return;
    const {target} = event;
    if (target && (/^(input|textarea|select)$/i.test(target.tagName) || target.isContentEditable)) return;
    const key = event.key.toLowerCase();
    if (EDITING_KEYS.has(key) || ((event.ctrlKey || event.metaKey) && EDITING_SHORTCUTS.has(key))) event.stopImmediatePropagation();
  }, true);
  window.addEventListener('mousemove', (event) => {
    if (place() !== 'left' || (!event.buttons && !trashing)) return;
    const over = event.buttons !== 0 && panel.isConnected && event.clientX < panel.getBoundingClientRect().right && isDraggingBlock();
    if (over === trashing) return;
    trashing = over;
    update();
  }, true);
  // Menus open on a click: T3 has to step aside at once.
  for (const type of ['mousedown', 'click']) document.addEventListener(type, () => requestAnimationFrame(() => update()), true);
  // Catches what no event reports: modals opening over the pane, the wrapper being replaced.
  setInterval(() => {
    // Nothing opens during a drag, and asking what is where makes the page lay out everything that has moved.
    if (!document.hidden && !isDraggingBlock()) update();
  }, 200);
  render();
  update();

  return {
    setEdits: (count) => {
      edits = count;
      render();
    },
    select,
    /** The editor went to another of its own tabs. */
    showEditor: () => setMain(false)
  };
};
