// AgentWarp: T3 Code in the editor. There is one T3, and it can be in one of three places:
//  - under the stage, where "Sprites / T3" tabs switch the whole area
//  - in place of the code area, with a "T3 Code" tab next to Code, Costumes and Sounds. The stage and
//    the sprites stay next to it
//  - large, over everything below the menu bar
//
// The stage above and the width of the code area are never touched. T3 Code is a native view the
// main process owns (src-main/t3-view.js); this file only reports where it goes and whether it is
// showing. Switching to the sprites hides that view without unloading it, so the conversation,
// the unsent draft and running tasks are still there when it comes back.
//
// The last two only lie over the editor, which stays as it is, in its size.
import styles from './pane.css';

const STORAGE_KEY = 'agentwarp:pane';
/** Keys that would change blocks hidden behind T3. */
const EDITING_KEYS = new Set(['delete', 'backspace']);
const EDITING_SHORTCUTS = new Set(['z', 'y', 'x', 'c', 'v']);
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" aria-hidden="true"><path fill="currentColor" d="M5 3.5h10A2.5 2.5 0 0 1 17.5 6v5.5A2.5 2.5 0 0 1 15 14h-4.2l-3.6 2.9a.6.6 0 0 1-1-.5V14H5a2.5 2.5 0 0 1-2.5-2.5V6A2.5 2.5 0 0 1 5 3.5Z"/></svg>';

const STRINGS = {
  ja: {
    sprites: 'スプライト',
    t3: 'T3',
    undo: (n) => `↶ AIの編集 (${n})`,
    undoTitle: 'エージェントの最後の編集だけを元に戻します。自分の編集はそのまま残ります。',
    menu: 'T3 の接続と設定',
    expand: 'T3 を大きく表示',
    shrink: '元の大きさに戻す'
  },
  en: {
    sprites: 'Sprites',
    t3: 'T3',
    undo: (n) => `↶ AI edits (${n})`,
    undoTitle: "Undo only the agent's last edit. Your own edits stay.",
    menu: 'T3 connection and settings',
    expand: 'Make T3 large',
    shrink: 'Back to the normal size'
  }
};

export default ({getLocale, onUndo}) => {
  let tab = 't3';
  try {
    if (localStorage.getItem(STORAGE_KEY) === 'sprites') tab = 'sprites';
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
  const size = button(() => {
    expanded = !expanded;
    if (expanded) select('t3');
    else update();
    render();
  });
  size.className = styles.action;
  size.dataset.agentwarpExpand = '';
  const menu = button(() => AgentWarpDesktop.t3Menu());
  menu.className = styles.action;
  menu.textContent = '⋯';
  bar.append(tabs.sprites, tabs.t3, spacer, undo, size, menu);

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
    return tab === 't3' ? 'pane' : null;
  };

  /** Keep the tab in the list, looking like the ones around it. */
  const placeMainTab = () => {
    const list = document.querySelector('ul[class*="gui_tab-list"]');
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
      tabs[name].setAttribute('aria-selected', String((place() === 'area' ? 'sprites' : tab) === name));
    }
    undo.hidden = edits === 0;
    undo.textContent = strings.undo(edits);
    undo.title = strings.undoTitle;
    size.textContent = expanded ? '⤡' : '⤢';
    size.title = expanded ? strings.shrink : strings.expand;
    size.setAttribute('aria-label', size.title);
    size.setAttribute('aria-pressed', String(expanded));
    menu.title = strings.menu;
    menu.setAttribute('aria-label', strings.menu);
  };

  const select = (name) => {
    tab = name;
    if (name === 't3') {
      if (!expanded) main = false; // T3 moves down here
    } else if (expanded) {
      expanded = false;
      main = false;
    }
    try {
      localStorage.setItem(STORAGE_KEY, name);
    } catch (e) {
      // only remembered for this window then
    }
    render();
    update();
  };

  /** A native view covers everything, so step aside for modals, menus and the full screen stage. */
  const isCovered = (rect) => {
    const isOther = (x, y) => {
      const element = document.elementFromPoint(x, y);
      return element !== null && element !== host;
    };
    const xs = [rect.left + 4, rect.left + (rect.width / 2), rect.right - 4];
    const ys = [rect.top + 4, rect.top + (rect.height / 2), rect.bottom - 4];
    if (xs.some((x) => ys.some((y) => isOther(x, y)))) return true;
    // Menus of the menu bar hang into T3 from above when it is large, and are narrower than the steps so far.
    for (let x = rect.left + 4; (expanded || main) && x < rect.right; x += 60) if (isOther(x, rect.top + 4)) return true;
    return false;
  };

  const update = () => {
    const wrapper = document.querySelector('[class*="gui_target-wrapper"]');
    const list = wrapper && placeMainTab();
    if (main && !list) main = false;
    const where = place();
    if (wrapper) {
      const barParent = expanded ? cover : wrapper;
      const hostParent = where === 'area' ? area : barParent;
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
    if (wrapper && where) {
      const rect = host.getBoundingClientRect();
      if (rect.width >= 80 && rect.height >= 80 && !isCovered(rect)) {
        layout = {
          visible: true,
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
          wide: where !== 'pane',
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
  // Menus open on a click: T3 has to step aside at once.
  for (const type of ['mousedown', 'click']) document.addEventListener(type, () => requestAnimationFrame(() => update()), true);
  // Catches what no event reports: modals opening over the pane, the wrapper being replaced.
  setInterval(() => {
    if (!document.hidden) update();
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
