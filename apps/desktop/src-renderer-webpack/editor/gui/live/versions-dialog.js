// AgentWarp: the window behind the "History" button. Saves the project, names versions, goes back to one.
import styles from './versions.css';

const STRINGS = {
  ja: {
    title: '履歴',
    close: '閉じる',
    save: 'ファイルに保存',
    saving: '保存しています…',
    unsaved: 'まだ保存していない変更があります',
    saved: 'すべて保存済みです',
    noFile: 'まだファイルがありません',
    keep: '今の状態を残す',
    name: '名前（例: 2番まで完成）',
    restore: 'この版に戻す',
    hint: '戻す前の状態も自動で残るので、いつでも行き来できます。ファイルは保存するまで変わりません。',
    empty: 'まだ版がありません。保存したときと、エージェントが編集を始める前に自動で残ります。',
    all: 'TurboWarp の復元ポイント',
    alternatives: '別案',
    alternativeName: '別案の名前（例: 重力あり）',
    begin: '別案を試す',
    look: '見る',
    away: '片付ける',
    adopted: '採用済み',
    here: 'この画面',
    original: '元の作品に取り込むには、エージェントに「この別案を採用して」と頼みます。',
    current: '今の状態',
    inFile: '保存済み',
    kinds: {auto: '自動', edit: 'AIの編集の前', saved: '保存', restore: '版を戻す前', named: '名前なし', returned: '戻ってきた版', adopted: '別案を採用'},
    agent: 'AIが作成'
  },
  en: {
    title: 'History',
    close: 'Close',
    save: 'Save to file',
    saving: 'Saving…',
    unsaved: 'There are unsaved changes',
    saved: 'Everything is saved',
    noFile: 'No file yet',
    keep: 'Keep this version',
    name: 'Name (for example: chorus done)',
    restore: 'Go back to this',
    hint: 'What you have now is kept too, so you can always return. The file does not change until you save.',
    empty: 'No versions yet. One is kept whenever you save, and before an agent starts editing.',
    all: 'TurboWarp\'s restore points',
    alternatives: 'Alternatives',
    alternativeName: 'Name (for example: with gravity)',
    begin: 'Try an alternative',
    look: 'Show',
    away: 'Put away',
    adopted: 'Taken over',
    here: 'This window',
    original: 'To take one over, ask the agent: “use this alternative”.',
    current: 'Now',
    inFile: 'Saved',
    kinds: {auto: 'Automatic', edit: 'Before AI edits', saved: 'Saved', restore: 'Before going back', named: 'No name', returned: 'Came back', adopted: 'Alternative taken over'},
    agent: 'by AI'
  }
};

export default ({versions, getLocale, getTitle, openRestorePoints}) => {
  const element = (tag, className, text) => {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  const open = () => {
    if (document.querySelector('dialog[data-agentwarp-versions]')) return;
    const locale = String(getLocale());
    const strings = locale.startsWith('ja') ? STRINGS.ja : STRINGS.en;
    const dialog = element('dialog', styles.dialog);
    dialog.dataset.agentwarpVersions = '';
    dialog.setAttribute('aria-label', strings.title);
    const urls = [];
    const date = new Intl.DateTimeFormat(locale, {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});

    const button = (text, run, className) => {
      const b = element('button', className, text);
      b.type = 'button';
      b.addEventListener('click', run);
      return b;
    };
    const head = element('div', styles.head);
    const close = button('✕', () => dialog.close(), styles.close);
    close.title = strings.close;
    close.setAttribute('aria-label', strings.close);
    const heading = element('h2');
    head.append(heading, close);

    const problem = element('p', styles.problem);
    problem.setAttribute('role', 'alert');
    /** Everything waits while something is going on. */
    const during = async (b, text, run) => {
      const before = b.textContent;
      const controls = [...dialog.querySelectorAll('button, input')];
      b.textContent = text;
      problem.textContent = '';
      for (const c of controls) c.disabled = true;
      try {
        await run();
      } catch (error) {
        problem.textContent = (error && error.message) || String(error);
      }
      b.textContent = before;
      for (const c of controls) c.disabled = false;
    };

    const file = element('div', styles.row);
    const fileText = element('span', styles.grow);
    const save = button(strings.save, () => during(save, strings.saving, async () => {
      await versions.saveOrAsk();
      await refresh();
    }), styles.primary);
    save.dataset.agentwarpSave = '';
    file.append(fileText, save);

    const form = element('form', styles.row);
    const name = element('input', styles.grow);
    name.placeholder = strings.name;
    name.setAttribute('aria-label', strings.name);
    name.maxLength = 100;
    const keep = element('button', '', strings.keep);
    keep.type = 'submit';
    form.append(name, keep);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      during(keep, strings.keep, async () => {
        await versions.keep(name.value.trim());
        name.value = '';
        await refresh();
      });
    });

    const list = element('ul', styles.list);
    const others = element('section');
    const otherList = element('ul', styles.alternatives);
    const beginForm = element('form', styles.row);
    const beginName = element('input', styles.grow);
    beginName.placeholder = strings.alternativeName;
    beginName.setAttribute('aria-label', strings.alternativeName);
    beginName.maxLength = 100;
    beginName.required = true;
    const begin = element('button', '', strings.begin);
    begin.type = 'submit';
    begin.dataset.agentwarpBegin = '';
    beginForm.append(beginName, begin);
    beginForm.addEventListener('submit', (event) => {
      event.preventDefault();
      during(begin, strings.begin, async () => {
        await versions.begin(beginName.value.trim(), true);
        dialog.close();
      });
    });
    others.append(element('h3', '', strings.alternatives), otherList, beginForm, element('small', '', strings.original));

    const foot = element('div', styles.foot);
    foot.append(element('span', styles.grow, strings.hint), button(strings.all, () => {
      dialog.close();
      openRestorePoints();
    }, styles.link));

    const refresh = async () => {
      heading.textContent = `${strings.title} — ${getTitle()}`;
      const {file: fileName, unsaved} = versions.status();
      fileText.textContent = `${fileName || strings.noFile}${fileName || unsaved ? ` — ${unsaved ? strings.unsaved : strings.saved}` : ''}`;
      const {versions: all, alternative, alternatives} = await versions.list();
      if (alternative) heading.textContent += ` (${strings.alternatives}: ${alternative})`;
      otherList.replaceChildren(...alternatives.map((a) => {
        const item = element('li');
        item.dataset.line = a.line;
        item.append(element('strong', styles.grow, a.name));
        if (a.adopted) item.append(element('small', '', strings.adopted));
        if (a.here) {
          item.append(element('span', styles.current, strings.here));
          return item;
        }
        item.append(button(strings.look, () => {
          dialog.close();
          versions.show(a.line).catch((error) => window.alert(error.message));
        }));
        const away = button(strings.away, () => during(away, strings.away, async () => {
          await versions.putAway(a.line);
          await refresh();
        }));
        item.append(away);
        return item;
      }));
      list.replaceChildren(...all.map((v) => {
        const item = element('li');
        item.dataset.version = v.id;
        const picture = element('img');
        picture.alt = '';
        versions.thumbnail(v.id).then((url) => {
          urls.push(url);
          picture.src = url;
        }, () => {});
        const what = element('div', styles.grow);
        const title = element('strong', '', v.name || strings.kinds[v.kind] || strings.kinds.auto);
        const details = [date.format(new Date(v.created * 1000)), v.by === 'agent' && v.kind === 'named' && strings.agent, v.saved && v.kind !== 'saved' && strings.inFile].filter(Boolean);
        what.append(title, element('small', '', details.join(' · ')));
        item.append(picture, what);
        if (v.current) {
          item.append(element('span', styles.current, strings.current));
        } else {
          item.append(button(strings.restore, () => {
            // This would lie over the loading screen and over questions about the extensions of the project.
            dialog.close();
            versions.restore(v.id).catch((error) => window.alert((error && error.message) || String(error)));
          }));
        }
        return item;
      }));
      if (!all.length) list.append(element('li', styles.empty, strings.empty));
    };

    dialog.append(head, file, form, problem, list, others, foot);
    // Typing in here is not for the editor or the project.
    for (const type of ['keydown', 'keyup', 'keypress']) dialog.addEventListener(type, (event) => event.stopPropagation());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => {
      for (const url of urls) URL.revokeObjectURL(url);
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
    refresh().catch((error) => { problem.textContent = error.message || String(error); });
  };

  return {open};
};
