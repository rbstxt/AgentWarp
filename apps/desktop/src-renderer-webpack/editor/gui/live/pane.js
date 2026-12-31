// AgentWarp: "Sprites / T3" tabs for the whole area under the stage.
//
// The stage above and the width of the code area are never touched. T3 Code is a native view the
// main process owns (src-main/t3-view.js); this file only reports where it goes and whether it is
// showing. Switching to the sprites hides that view without unloading it, so the conversation,
// the unsent draft and running tasks are still there when it comes back.
//
// Large, T3 covers everything below the menu bar. The editor under it stays as it is, in its size.
import styles from './pane.css';

const STORAGE_KEY = 'agentwarp:pane';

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

  const render = () => {
    const strings = String(getLocale()).startsWith('ja') ? STRINGS.ja : STRINGS.en;
    for (const name of Object.keys(tabs)) {
      tabs[name].textContent = strings[name];
      tabs[name].setAttribute('aria-selected', String(tab === name));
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
    if (name !== 't3') expanded = false;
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
    // Menus of the menu bar hang into a large T3 from above, and are narrower than the steps so far.
    for (let x = rect.left + 4; expanded && x < rect.right; x += 60) if (isOther(x, rect.top + 4)) return true;
    return false;
  };

  const update = () => {
    const wrapper = document.querySelector('[class*="gui_target-wrapper"]');
    if (wrapper) {
      const parent = expanded ? cover : wrapper;
      if (bar.parentNode !== parent || host.parentNode !== parent) {
        // T3 itself is not in this page, so moving its box around loads nothing again.
        parent.insertBefore(bar, parent.firstChild);
        parent.appendChild(host);
        if (expanded) document.body.appendChild(cover);
        else cover.remove();
        observer.disconnect();
        observer.observe(host);
        observer.observe(wrapper);
      }
      // React may rewrite the class when it re-renders the wrapper.
      wrapper.classList.add('aw-pane');
      wrapper.classList.toggle('aw-t3', tab === 't3');
    }
    // The full screen stage and the player have no pane.
    cover.hidden = !wrapper;
    document.body.classList.toggle('aw-t3-open', !!wrapper && tab === 't3');
    let layout = {visible: false};
    if (wrapper && tab === 't3') {
      const rect = host.getBoundingClientRect();
      if (rect.width >= 80 && rect.height >= 80 && !isCovered(rect)) {
        layout = {
          visible: true,
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
          wide: expanded,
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
    select
  };
};
