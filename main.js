'use strict';

const SONGS_CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vRAJDrPTQPutsgc-knfu0R7GhvQfJ09RcDu3qMxVRROQaZeJriynul5peNfpRtS5KLvX87DzsW1Uzzm/pub?output=csv';
const LIST_SEPARATOR = '、';
const NEW_PERIOD_MONTHS = 1; // 更新日がこの月数以内なら NEW
const FAVORITES_KEY = 'repertoire.favorites';

// ジャンルボタンは 1 グループを 1 段にして並べる。count は段の中を曲数順、fixed は書いた順。
// どのグループにもないジャンルは、もう 1 段足して曲数順に並べる。
// 名前はスプレッドシートの表記と一字一句そろえること（「・」と「•」は別の文字）。
const GENRE_GROUPS = [
  { order: 'count', names: ['アニソン', 'J-POP', '邦ロック', 'アイドル', '声優', 'K-POP', 'ボカロ', 'ドラマ', '昭和', '洋楽', 'VTuber・Vsinger', '演歌', 'ゲーム'] },
  // アイマス系は曲数に関係なく隣り合わせにする
  { order: 'fixed', names: ['アイマス', 'デレマス', '学マス', 'ラブライブ！', 'ナナシス', 'ハロプロ', 'ウマ娘', 'プリキュア', 'ディズニー', 'サンリオ', 'ジブリ'] },
];

// 画面の状態はここだけに持つ。DOM は render() がこれを写すだけ。
const state = {
  query: '',
  genres: new Set(),
  specials: new Set(), // SPECIAL_FILTERS のキー。ジャンルの選択とも互いにも AND でかかる
  artists: new Set(),
  works: new Set(),
};

let songs = [];

const $ = (selector, root = document) => root.querySelector(selector);

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// ---------- データ ----------

// 全角半角・大文字小文字・カタカナひらがなの違いを無視して比べるための正規化
function normalize(text) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .trim();
}

function splitList(value) {
  return value.split(LIST_SEPARATOR).map(v => v.trim()).filter(Boolean);
}

// RFC 4180 形式。引用符内のカンマ・改行・"" エスケープに対応する
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row);
      row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }

  const [headers = [], ...body] = rows;
  const keys = headers.map(h => h.trim());
  return body.map(cols => Object.fromEntries(keys.map((k, i) => [k, (cols[i] ?? '').trim()])));
}

// 「2026/12/19」「2026-12-19」などを日付にする。読めなければ null
function parseDate(text) {
  const match = text.match(/^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})/);
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
}

const newSince = new Date();
newSince.setHours(0, 0, 0, 0);
newSince.setMonth(newSince.getMonth() - NEW_PERIOD_MONTHS);

// お気に入りはこの端末のブラウザにだけ保存する。曲 ID がないので「タイトル + アーティスト」を目印にする
function readFavorites() {
  try {
    const saved = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]');
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

const favorites = new Set(readFavorites());

function toggleFavorite(song) {
  if (favorites.has(song.key)) favorites.delete(song.key);
  else favorites.add(song.key);
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([...favorites]));
  } catch {
    // 保存できない環境（容量切れなど）でも、開いている間は♡が効く
  }
}

// ジャンルの行の先頭に並ぶ、ジャンル以外の絞り込み。並び順もこの順（お気に入り → NEW）
const SPECIAL_FILTERS = {
  fav: { label: 'お気に入り', test: song => favorites.has(song.key) },
  new: { label: 'NEW', test: song => song.isNew },
};

function compareSongs(a, b) {
  return (favorites.has(b.key) - favorites.has(a.key))
    || (b.isNew - a.isNew)
    || (a.isNew && b.isNew ? b.updated - a.updated : 0);
}

function toSong(row) {
  const title = row['タイトル'] ?? '';
  const artist = row['アーティスト'] ?? '';
  const work = row['作品名'] ?? '';
  const genre = row['ジャンル'] ?? '';
  const updated = parseDate(row['更新日'] ?? '');
  return {
    title,
    artist,
    work,
    genre,
    artists: splitList(artist),
    works: splitList(work),
    genres: splitList(genre),
    key: `${title}\t${artist}`,
    updated,
    isNew: updated !== null && updated >= newSince,
    // 「ボカロ」のようにジャンル名で探す人もいるので、ジャンルも検索対象に入れる
    haystack: normalize(`${title}\n${artist}\n${work}\n${genre}`),
    element: null,
  };
}

function countBy(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return counts;
}

function groupGenres(counts) {
  const byCount = (a, b) => counts.get(b) - counts.get(a);
  const listed = new Set(GENRE_GROUPS.flatMap(g => g.names));
  const others = { order: 'count', names: [...counts.keys()].filter(name => !listed.has(name)) };
  return [...GENRE_GROUPS, others]
    .map(group => {
      const present = group.names.filter(name => counts.has(name));
      return group.order === 'count' ? present.sort(byCount) : present;
    })
    .filter(names => names.length);
}

// ignore に渡した条件だけを外して判定する。ドロップダウンの件数を「他の条件と組み合わせた結果」で出すのに使う
function matches(song, ...ignore) {
  return (!state.query || song.haystack.includes(state.query))
    && [...state.specials].every(key => ignore.includes(key) || SPECIAL_FILTERS[key].test(song))
    && (ignore.includes('genres') || state.genres.size === 0 || song.genres.some(g => state.genres.has(g)))
    && (ignore.includes('artists') || state.artists.size === 0 || song.artists.some(a => state.artists.has(a)))
    && (ignore.includes('works') || state.works.size === 0 || song.works.some(w => state.works.has(w)));
}

function hasActiveFilter() {
  return Boolean(state.query || state.specials.size || state.genres.size || state.artists.size || state.works.size);
}

function clearAll() {
  state.query = '';
  state.genres.clear();
  state.specials.clear();
  state.artists.clear();
  state.works.clear();
  $('#searchBox').value = '';
  for (const facet of facets) facet.reset();
  render();
  $('#searchBox').focus();
}

// ---------- 描画 ----------

function createSongCard(song) {
  const meta = [song.work, song.genre].filter(Boolean)
    .map(text => el('span', { textContent: text }));
  const fav = el('button', { type: 'button', className: 'fav-button', ariaLabel: `「${song.title}」をお気に入りにする` });
  fav.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.5s-7.5-4.6-9.2-9.4C1.6 7.6 3.9 4.5 7.2 4.5c2 0 3.6 1.1 4.8 2.8 1.2-1.7 2.8-2.8 4.8-2.8 3.3 0 5.6 3.1 4.4 6.6-1.7 4.8-9.2 9.4-9.2 9.4z"/></svg>';
  fav.ariaPressed = String(favorites.has(song.key));
  fav.addEventListener('click', () => {
    toggleFavorite(song);
    fav.ariaPressed = String(favorites.has(song.key));
    // 押した曲がその場で先頭へ飛ぶと見失うので、並べ替えは次に絞り込みを変えたときに回す
    renderTagButtons();
  });
  return el('li', { className: 'song-card' }, [
    el('div', { className: 'song-body' }, [
      el('p', { className: 'song-title', textContent: song.title }),
      ...(song.artist ? [el('p', { className: 'song-artist', textContent: song.artist })] : []),
      ...(meta.length ? [el('p', { className: 'song-meta' }, meta)] : []),
    ]),
    el('div', { className: 'song-side' }, [
      ...(song.isNew ? [el('span', { className: 'new-badge', textContent: 'NEW' })] : []),
      fav,
    ]),
  ]);
}

// 1500 枚のカードを全部置いて hidden を切り替えると、スマホでは絞り込むたびに固まる。
// 条件に合う曲だけを PAGE_SIZE 枚ずつ置き、一覧の末尾が近づいたら続きを足す。カードは初めて出すときに作って使い回す
const PAGE_SIZE = 60;
let matched = [];
let shownCount = 0;

const moreObserver = new IntersectionObserver(entries => {
  if (entries.some(entry => entry.isIntersecting)) showMoreSongs();
}, { rootMargin: '0px 0px 1200px 0px' });

function showMoreSongs() {
  const next = matched.slice(shownCount, shownCount + PAGE_SIZE);
  if (next.length === 0) return;
  $('#songsList').append(...next.map(song => (song.element ??= createSongCard(song))));
  shownCount += next.length;
  // 足した後も末尾が見えたままだと通知が来ないので、監視し直して判定させる
  const sentinel = $('#listEnd');
  moreObserver.unobserve(sentinel);
  if (shownCount < matched.length) moreObserver.observe(sentinel);
}

function renderSongs() {
  $('#songsList').replaceChildren();
  shownCount = 0;
  showMoreSongs();
}

// 適用中の条件をチップで常に見せる。各チップは押すとその条件だけを外す
function renderChips() {
  const chips = [
    ...[...state.specials].map(key => ({ label: SPECIAL_FILTERS[key].label, kind: '', remove: () => state.specials.delete(key) })),
    ...[...state.genres].map(v => ({ label: v, kind: 'ジャンル', remove: () => state.genres.delete(v) })),
    ...[...state.artists].map(v => ({ label: v, kind: 'アーティスト', remove: () => state.artists.delete(v) })),
    ...[...state.works].map(v => ({ label: v, kind: '作品名', remove: () => state.works.delete(v) })),
  ];
  const list = $('#filterChips');
  list.replaceChildren(...chips.map((chip, index) => {
    const button = el('button', {
      type: 'button',
      className: 'chip',
      ariaLabel: `${chip.kind}「${chip.label}」の絞り込みを外す`,
    }, [el('span', { className: 'chip-label', textContent: chip.label }), el('span', { className: 'chip-x', ariaHidden: 'true' })]);
    button.addEventListener('click', () => {
      chip.remove();
      render();
      // 押したチップが消えてもフォーカスを見失わないよう、同じ位置の次のチップか検索欄へ移す
      const remaining = list.querySelectorAll('.chip');
      const next = remaining[index] ?? remaining[remaining.length - 1];
      (next ?? $('#searchBox')).focus();
    });
    return el('li', {}, [button]);
  }));
  list.hidden = chips.length === 0;
  $('#clearFiltersBtn').hidden = !hasActiveFilter();
}

// 横スクロールの行がはみ出しているときだけ「全部見る」を出す。広げた後は「閉じる」のために残す
function syncExpandToggles() {
  for (const box of document.querySelectorAll('.collapsible')) {
    const toggle = $('.expand-toggle', box);
    const expanded = box.classList.contains('is-expanded');
    const overflowing = [...box.querySelectorAll('.scroll-row')].some(row => row.scrollWidth > row.clientWidth);
    toggle.hidden = !expanded && !overflowing;
  }
}

function render() {
  matched = songs.filter(song => matches(song)).sort(compareSongs);
  const visible = matched.length;
  renderSongs();

  $('#resultCount').textContent = hasActiveFilter()
    ? `${songs.length}曲中 ${visible}曲`
    : `全${songs.length}曲`;
  $('#searchClear').hidden = !$('#searchBox').value;

  $('#songsList').hidden = visible === 0;
  const empty = $('#emptyState');
  empty.hidden = visible > 0;
  if (visible === 0) {
    const reset = el('button', { type: 'button', className: 'pill', textContent: '絞り込みをすべて解除' });
    reset.addEventListener('click', clearAll);
    empty.replaceChildren(el('p', { textContent: '該当する曲がありません。' }), reset);
  }

  renderTagButtons();
  for (const facet of facets) facet.sync(visible);
  renderChips();
  syncExpandToggles();
}

// 下までスクロールした状態で条件を変えたら、結果の先頭（件数）まで戻して変化が見えるようにする
function revealResults() {
  const bar = $('#resultBar');
  if (bar.getBoundingClientRect().top < 0) bar.scrollIntoView({ block: 'start' });
}

function createTagButton(label) {
  return el('button', { type: 'button', className: 'tag-button pill' }, [
    el('span', { textContent: label }),
    el('span', { className: 'tag-count' }),
  ]);
}

function createGenreButton(genre) {
  const button = createTagButton(genre || 'すべて');
  button.dataset.genre = genre;
  return button;
}

// ドロップダウンと同じ規則: 件数は他の条件と組み合わせた数。0 曲になるボタンは隠し、「すべて」と選択中のものは残す
function renderTagButtons() {
  const specialKeys = Object.keys(SPECIAL_FILTERS);
  const genrePool = songs.filter(song => matches(song, 'genres'));
  const genreCounts = countBy(genrePool.flatMap(song => song.genres));
  // 「すべて」はジャンルとお気に入り・NEW を全部外すので、それらを無視した件数を出す
  const allCount = songs.filter(song => matches(song, 'genres', ...specialKeys)).length;
  for (const button of $('#filterTags').querySelectorAll('.tag-button')) {
    const { genre, filter } = button.dataset;
    let count, selected;
    if (filter) {
      count = songs.filter(song => SPECIAL_FILTERS[filter].test(song) && matches(song, filter)).length;
      selected = state.specials.has(filter);
    } else if (genre) {
      count = genreCounts.get(genre) ?? 0;
      selected = state.genres.has(genre);
    } else {
      count = allCount;
      selected = state.genres.size === 0 && state.specials.size === 0;
    }
    button.ariaPressed = String(selected);
    button.hidden = !selected && count === 0;
    $('.tag-count', button).textContent = count;
  }
  for (const row of $('#filterTags').children) {
    row.hidden = !row.querySelector('.tag-button:not([hidden])');
  }
}

function renderGenreTags() {
  const specialButtons = Object.entries(SPECIAL_FILTERS).map(([key, { label }]) => {
    const button = createTagButton(label);
    button.dataset.filter = key;
    return button;
  });
  // 1 段目の先頭に「すべて」とお気に入り・NEW を置く
  const rows = groupGenres(countBy(songs.flatMap(s => s.genres))).map(names => names.map(createGenreButton));
  const lead = [createGenreButton(''), ...specialButtons];
  if (rows.length) rows[0].unshift(...lead);
  else rows.push(lead);
  $('#filterTags').replaceChildren(...rows.map(buttons =>
    el('div', { className: 'genre-row scroll-row' }, buttons)));
}

// ---------- ドロップダウン（アーティスト / 作品名） ----------

const facets = [];
const finePointer = matchMedia('(pointer: fine)');
// style.css の @media (max-width: 700px) と同じ値。この幅ではパネルが全画面シートになる
const sheetLayout = matchMedia('(max-width: 700px)');
let openFacet = null;

function createFacet(root) {
  const key = root.dataset.facet; // 'artists' | 'works'
  const selected = state[key];
  const label = $('.dropdown-label', root).textContent;
  const button = $('.dropdown-button', root);
  const count = $('.dropdown-count', root);
  const panel = $('.dropdown-panel', root);
  const search = $('.dropdown-search', panel);
  const list = $('.dropdown-items', panel);
  const done = $('.dropdown-done', panel);
  const noMatch = el('p', { className: 'dropdown-empty', textContent: '見つかりません', hidden: true });
  let items = [];

  function hide({ restoreFocus }) {
    panel.hidden = true;
    button.ariaExpanded = 'false';
    if (openFacet === facet) openFacet = null;
    if (restoreFocus) button.focus();
  }

  const facet = {
    root,
    hide,
    populate() {
      const collator = new Intl.Collator('ja');
      items = [...new Set(songs.flatMap(s => s[key]))].sort(collator.compare).map(value => {
        const input = el('input', { type: 'checkbox', value });
        const countLabel = el('span', { className: 'dropdown-item-count' });
        const node = el('label', { className: 'dropdown-item' }, [
          input,
          el('span', { className: 'dropdown-item-label', textContent: value }),
          countLabel,
        ]);
        return { value, node, input, countLabel, needle: normalize(value), reachable: 0 };
      });
      list.replaceChildren(...items.map(i => i.node), noMatch);
    },
    // 今の条件で 0 曲になる項目は隠す。ただし選択中の項目は外せるよう残す
    filterItems() {
      const query = normalize(search.value);
      const hits = items.filter(item => item.needle.includes(query));
      let shown = 0;
      for (const item of items) {
        const show = item.needle.includes(query) && (item.reachable > 0 || selected.has(item.value));
        item.node.hidden = !show;
        if (show) shown++;
      }
      noMatch.hidden = shown > 0;
      // 名前はあるのに隠れている場合は「見つかりません」と言わず、絞り込みのせいだと伝える
      noMatch.textContent = hits.length === 0
        ? '見つかりません'
        : hits.length === 1
          ? `「${hits[0].value}」は今の絞り込みでは0曲です`
          : `一致する${hits.length}件は、今の絞り込みではどれも0曲です`;
    },
    // 他の条件と組み合わせた件数。このリスト自身の選択は無視するので、チェックしても他の項目は消えない
    syncItems() {
      const reachable = countBy(songs.filter(song => matches(song, key)).flatMap(song => song[key]));
      for (const item of items) {
        item.reachable = reachable.get(item.value) ?? 0;
        item.input.checked = selected.has(item.value);
        item.countLabel.textContent = `${item.reachable}曲`;
        item.node.classList.toggle('is-empty', item.reachable === 0);
      }
      facet.filterItems();
    },
    sync(visible) {
      // 数百項目の書き換えは重いので、閉じている間はしない。開くときにまとめて合わせる
      if (!panel.hidden) facet.syncItems();
      count.hidden = selected.size === 0;
      count.textContent = selected.size;
      if (selected.size) button.setAttribute('aria-label', `${label}（${selected.size}件選択中）`);
      else button.removeAttribute('aria-label');
      // パネルが結果一覧を覆っている間も、選んだ結果の件数をここで見せる
      done.textContent = `${visible}曲を表示`;
    },
    open() {
      if (openFacet && openFacet !== facet) openFacet.close({ restoreFocus: false });
      openFacet = facet;
      facet.syncItems();
      panel.hidden = false;
      button.ariaExpanded = 'true';
      // 全画面シートは端末の「戻る」で閉じられるよう履歴を一段積む（Android の標準動作）
      if (sheetLayout.matches) history.pushState({ sheet: key }, '');
      // タッチ端末で検索欄にフォーカスするとキーボードがリストの半分を隠すので、パネル自体に移すだけにする
      (finePointer.matches ? search : panel).focus();
    },
    close({ restoreFocus = true } = {}) {
      if (panel.hidden) return;
      // 履歴を積んでいたら戻るボタンと同じ経路（popstate）で閉じ、履歴に余分な段を残さない
      if (history.state?.sheet === key) history.back();
      else hide({ restoreFocus });
    },
    reset() {
      search.value = '';
      facet.filterItems();
    },
  };

  button.addEventListener('click', () => (panel.hidden ? facet.open() : facet.close()));
  done.addEventListener('click', () => { facet.close(); revealResults(); });
  search.addEventListener('input', () => facet.filterItems());
  // Tab でパネルの外へ出たら閉じる
  root.addEventListener('focusout', event => {
    if (event.relatedTarget && !root.contains(event.relatedTarget)) facet.close({ restoreFocus: false });
  });
  list.addEventListener('change', event => {
    const { value, checked } = event.target;
    if (checked) selected.add(value);
    else selected.delete(value);
    render();
  });

  return facet;
}

// ---------- イベント ----------

function bindEvents() {
  const searchBox = $('#searchBox');
  searchBox.addEventListener('input', () => {
    state.query = normalize(searchBox.value);
    render();
    revealResults();
  });

  $('#searchClear').addEventListener('click', () => {
    searchBox.value = '';
    state.query = '';
    render();
    searchBox.focus();
  });

  $('#filterTags').addEventListener('click', event => {
    const button = event.target.closest('.tag-button');
    if (!button) return;
    const { genre, filter } = button.dataset;
    const toggle = (set, value) => (set.has(value) ? set.delete(value) : set.add(value));
    // 複数選べる。選択中をもう一度押すと外し、「すべて」はジャンルとお気に入り・NEW を全部外す
    if (filter) toggle(state.specials, filter);
    else if (genre) toggle(state.genres, genre);
    else {
      state.genres.clear();
      state.specials.clear();
    }
    render();
  });

  for (const toggle of document.querySelectorAll('.expand-toggle')) {
    toggle.addEventListener('click', () => {
      const expanded = toggle.ariaExpanded !== 'true';
      toggle.ariaExpanded = String(expanded);
      toggle.textContent = expanded ? '閉じる' : '全部見る';
      toggle.closest('.collapsible').classList.toggle('is-expanded', expanded);
    });
  }
  window.addEventListener('resize', syncExpandToggles);

  $('#clearFiltersBtn').addEventListener('click', clearAll);

  window.addEventListener('popstate', () => openFacet?.hide({ restoreFocus: true }));

  document.addEventListener('pointerdown', event => {
    if (openFacet && !openFacet.root.contains(event.target)) openFacet.close({ restoreFocus: false });
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && openFacet) openFacet.close();
  });
}

// ---------- 起動 ----------

async function loadSongs() {
  // ブラウザや Google 側に残った古い CSV を使わないよう、毎回違う URL で取りに行く
  const response = await fetch(`${SONGS_CSV_URL}&t=${Date.now()}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // 並び順は render() が compareSongs で決める。ここではスプレッドシートの順のまま持つ
  return parseCSV(await response.text()).map(toSong).filter(song => song.title);
}

function showLoadError() {
  $('#resultCount').textContent = '曲リストを読み込めませんでした';
  $('#songsList').hidden = true;
  const retry = el('button', { type: 'button', className: 'pill', textContent: 'もう一度読み込む' });
  retry.addEventListener('click', start, { once: true });
  const empty = $('#emptyState');
  empty.replaceChildren(el('p', { textContent: '通信状況を確認して、もう一度お試しください。' }), retry);
  empty.hidden = false;
}

async function start() {
  $('#emptyState').hidden = true;
  $('#resultCount').textContent = '読み込み中…';
  try {
    songs = await loadSongs();
  } catch (error) {
    console.error(error);
    showLoadError();
    return;
  }
  renderGenreTags();
  for (const facet of facets) facet.populate();
  render();
}

// 背景タイル: 1 段おきに上下反転させて継ぎ目を隠す。合成は一度だけ行い、以降は CSS の repeat に任せる
function composeBackground() {
  const img = new Image();
  img.src = 'img/nekocup.png';
  img.decode().then(() => {
    const canvas = el('canvas', { width: img.naturalWidth, height: img.naturalHeight * 2 });
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    ctx.translate(0, canvas.height);
    ctx.scale(1, -1);
    ctx.drawImage(img, 0, 0);
    canvas.toBlob(blob => {
      if (blob) document.documentElement.style.setProperty('--bg-tile', `url(${URL.createObjectURL(blob)})`);
    });
  }).catch(() => { /* 合成できなければ CSS の素のタイルのまま */ });
}

facets.push(...Array.from(document.querySelectorAll('.filter-dropdown'), createFacet));
bindEvents();
composeBackground();
start();
