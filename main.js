'use strict';

const SONGS_CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vRAJDrPTQPutsgc-knfu0R7GhvQfJ09RcDu3qMxVRROQaZeJriynul5peNfpRtS5KLvX87DzsW1Uzzm/pub?output=csv';
const BACKUP_CSV_URL = 'songs.csv'; // スプレッドシートも前回のリストも使えないときだけ読む予備
const LIST_SEPARATOR = '、';
const NEW_PERIOD_MONTHS = 1; // 更新日がこの月数以内なら NEW
const FAVORITES_KEY = 'repertoire.favorites';
const CSV_CACHE_KEY = 'repertoire.csv';
const URL_PARAMS = ['q', 's', 'genre', 'artist', 'work', 'new']; // アドレスに書く自分のパラメータ。これ以外（utm_source など）には触らない

// ジャンルボタンは 1 グループを 1 段にして並べる。count は段の中を曲数順、fixed は書いた順。
// どのグループにもないジャンルは、もう 1 段足して曲数順に並べる。
// 名前はスプレッドシートの表記と一字一句そろえること（「・」と「•」は別の文字）。
const GENRE_GROUPS = [
  { order: 'count', names: ['アニソン', 'J-POP', '邦ロック', 'アイドル', '声優', 'K-POP', 'ボカロ', 'ドラマ', '昭和', '洋楽', 'VTuber・Vsinger', '演歌', 'ゲーム'] },
  // アイマス系は曲数に関係なく隣り合わせにする
  { order: 'fixed', names: ['アイマス', 'デレマス', '学マス', 'ラブライブ！', 'ナナシス', 'ハロプロ', 'ウマ娘', 'プリキュア', 'ディズニー', 'サンリオ', 'ジブリ'] },
];

// アドレスに書くときのジャンル名。日本語のままだと %E3%83… という長い文字列になる。
// 配ったリンクが読めなくなるので、一度決めた綴りは変えないこと。ここにないジャンルは toParam() が符号にする
const GENRE_SLUGS = {
  'アニソン': 'anison', 'J-POP': 'j-pop', '邦ロック': 'rock', 'アイドル': 'idol', '声優': 'seiyu', 'K-POP': 'k-pop',
  'ボカロ': 'vocaloid', 'ドラマ': 'drama', '昭和': 'showa', '洋楽': 'yogaku', 'VTuber・Vsinger': 'vtuber', '演歌': 'enka', 'ゲーム': 'game',
  'アイマス': 'imas', 'デレマス': 'deremas', '学マス': 'gakumas', 'ラブライブ！': 'lovelive', 'ナナシス': 'nanasis', 'ハロプロ': 'helloproject',
  'ウマ娘': 'umamusume', 'プリキュア': 'precure', 'ディズニー': 'disney', 'サンリオ': 'sanrio', 'ジブリ': 'ghibli',
};

// 画面の状態はここだけに持つ。DOM は render() がこれを写すだけ。
const state = {
  query: '',
  genres: new Set(),
  specials: new Set(), // SPECIAL_FILTERS のキー。ジャンルの選択とも互いにも AND でかかる
  artists: new Set(),
  works: new Set(),
};

let songs = [];
let csvText = null; // 今表示している曲リストの CSV 原文。取り直した結果と比べるのに使う
let lastUpdated = null;
let staleNotice = false; // スプレッドシートから取れず、前回のリストか予備の CSV を見せている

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
  saveFavorites();
}

function saveFavorites() {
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
}

// ---------- アドレスと状態 ----------

// 文字列を 7 文字の符号（FNV-1a 32bit の 36 進）にする。
// 配ったリンクが読めなくなるので、計算方法は変えないこと
function shortCode(text) {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 0x01000193);
  return (hash >>> 0).toString(36).padStart(7, '0');
}

const PLAIN_TEXT = /^[\w .-]+$/; // アドレスにそのまま書いても % の付く文字にならないもの

// 条件の名前をアドレスに書く形にする。英数字だけの名前はそのまま読めるので符号にしない
function toParam(name) {
  return GENRE_SLUGS[name] ?? (PLAIN_TEXT.test(name) ? name : shortCode(name));
}

// 検索語は一覧から引けないので、元に戻せる形（UTF-16 の base64url）にする。UTF-8 より日本語が短くなる
function encodeQuery(text) {
  let bytes = '';
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    bytes += String.fromCharCode(unit >> 8, unit & 0xff);
  }
  return btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

function decodeQuery(code) {
  let bytes;
  try {
    bytes = atob(code.replaceAll('-', '+').replaceAll('_', '/'));
  } catch {
    return ''; // 途中で切れたリンクなど
  }
  let text = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    text += String.fromCharCode(bytes.charCodeAt(i) << 8 | bytes.charCodeAt(i + 1));
  }
  return text;
}

// 検索語・ジャンル・アーティスト・作品名・NEW をアドレスにする。お気に入りは端末ごとなので入れない。
// base のうち自分のパラメータだけを消して付け直すので、base に付いていた他のパラメータやハッシュは残る
function buildUrl(base, rawQuery) {
  const url = new URL(base);
  for (const name of URL_PARAMS) url.searchParams.delete(name);
  const q = rawQuery.trim();
  if (PLAIN_TEXT.test(q)) url.searchParams.set('q', q);
  else if (q) url.searchParams.set('s', encodeQuery(q));
  for (const [name, key] of LIST_PARAMS) {
    for (const value of state[key]) url.searchParams.append(name, toParam(value));
  }
  if (state.specials.has('new')) url.searchParams.set('new', '1');
  return url.href;
}

const LIST_PARAMS = [['genre', 'genres'], ['artist', 'artists'], ['work', 'works']]; // [パラメータ名, state と曲のキー]
let unresolvedParams = []; // まだどの名前か分からない [state のキー, アドレスの値]

function readUrlState() {
  const params = new URLSearchParams(location.search);
  const q = (params.get('q') ?? decodeQuery(params.get('s') ?? '')).trim();
  $('#searchBox').value = q;
  state.query = normalize(q);
  if (params.get('new') === '1') state.specials.add('new');
  unresolvedParams = LIST_PARAMS.flatMap(([name, key]) => params.getAll(name).map(value => [key, value]));
}

// 符号から名前を引くには曲リストが要るので、読み込むたびに残りを試す。名前がそのまま書かれたリンクと、
// GENRE_SLUGS に綴りを足す前に配った符号のリンクも受け付ける
function resolveUrlParams() {
  unresolvedParams = unresolvedParams.filter(([key, value]) => {
    const name = songs.flatMap(song => song[key]).find(name => [name, toParam(name), shortCode(name)].includes(value));
    if (name) state[key].add(name);
    return !name;
  });
}

let urlSyncTimer;

// Safari は 30 秒に 100 回を超えて replaceState を呼ぶと例外を投げる。打鍵のたびには書かず、手が止まってから 1 回だけ書く
function scheduleUrlSync() {
  clearTimeout(urlSyncTimer);
  urlSyncTimer = setTimeout(() => {
    const url = buildUrl(location.href, $('#searchBox').value);
    if (url !== location.href) history.replaceState(history.state, '', url);
  }, 300);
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
    const pressed = String(favorites.has(song.key));
    fav.ariaPressed = pressed;
    // ランダムのダイアログのカードは一覧のカードとは別物なので、一覧側の♡も合わせる
    const listFav = song.element && $('.fav-button', song.element);
    if (listFav) listFav.ariaPressed = pressed;
    // 押した曲がその場で先頭へ飛ぶと見失うので、並べ替えは次に絞り込みを変えたときに回す
    renderTagButtons();
    renderRequestBar();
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

function showMoreSongs(count = PAGE_SIZE) {
  const next = matched.slice(shownCount, shownCount + count);
  if (next.length === 0) return;
  $('#songsList').append(...next.map(song => (song.element ??= createSongCard(song))));
  shownCount += next.length;
  // 足した後も末尾が見えたままだと通知が来ないので、監視し直して判定させる
  const sentinel = $('#listEnd');
  moreObserver.unobserve(sentinel);
  if (shownCount < matched.length) moreObserver.observe(sentinel);
}

function renderSongs(minShown = 0) {
  $('#songsList').replaceChildren();
  shownCount = 0;
  showMoreSongs(Math.max(PAGE_SIZE, minShown));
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
      // 押したチップが消えてもフォーカスを見失わないよう、同じ位置の次のチップへ移す。
      // 最後の 1 つなら移さない（検索欄へ移すとスマホでキーボードが開いてしまう）
      const remaining = list.querySelectorAll('.chip');
      const next = remaining[index] ?? remaining[remaining.length - 1];
      next?.focus();
    });
    return el('li', {}, [button]);
  }));
  list.hidden = chips.length === 0;
  $('#clearFiltersBtn').hidden = !hasActiveFilter();
}

function formatDate(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

function renderNote() {
  const note = $('#resultNote');
  note.textContent = staleNotice
    ? '最新のリストを取得できないため、保存済みのリストを表示しています'
    : lastUpdated ? `最終更新 ${formatDate(lastUpdated)}` : '';
  note.hidden = !note.textContent;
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

// keepShown: 曲リストを取り直して差し替えるとき、読む位置が先頭に戻らないよう今出している枚数を保つ
function render({ keepShown = false } = {}) {
  matched = songs.filter(song => matches(song)).sort(compareSongs);
  const visible = matched.length;
  renderSongs(keepShown ? shownCount : 0);

  $('#resultCount').textContent = hasActiveFilter()
    ? `${songs.length}曲中 ${visible}曲`
    : `全${songs.length}曲`;
  $('#searchClear').hidden = !$('#searchBox').value;
  $('#randomBtn').disabled = visible === 0;
  renderNote();
  renderRequestBar();
  scheduleUrlSync();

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

  window.addEventListener('popstate', () => {
    openFacet?.hide({ restoreFocus: true });
    // 全画面シートの履歴を戻ると、アドレスは積む前の項目のものに戻っている
    scheduleUrlSync();
  });

  document.addEventListener('pointerdown', event => {
    if (openFacet && !openFacet.root.contains(event.target)) openFacet.close({ restoreFocus: false });
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && openFacet) openFacet.close();
  });
}

// ---------- 共有・ランダム・リクエスト ----------

const shareDialog = $('#shareDialog');
const randomDialog = $('#randomDialog');
const manualDialog = $('#manualDialog');
const moveDialog = $('#moveDialog');
const importDialog = $('#importDialog');
let shareLink = '';
let lastRandom = null;
let importSongs = [];
let toastTimer;

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  clearTimeout(toastTimer);
  // 空に戻して、同じ文言をもう一度出したときも読み上げられるようにする
  toastTimer = setTimeout(() => { toast.textContent = ''; }, 3000);
}

// アプリ内ブラウザは Clipboard API を断ることがあるので、textarea + execCommand に落とす。
// モーダルが開いていると外側は操作できないので、textarea はそのダイアログの中に置く
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 下の方法を試す
  }
  const previous = document.activeElement;
  const area = el('textarea', { className: 'copy-buffer', value: text, readOnly: true });
  ($('dialog[open]') ?? document.body).append(area);
  area.select();
  area.setSelectionRange(0, text.length); // iOS は select() だけでは選ばれない
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    // copied は false のまま
  }
  area.remove();
  previous?.focus({ preventScroll: true });
  return copied;
}

// コピーできなければ、手でコピーできるよう dialog の中に文字を出す（トーストはモーダルの裏に隠れる）
async function copyOrReveal(text, dialog, doneMessage) {
  if (await copyText(text)) {
    dialog.close();
    showToast(doneMessage);
    return;
  }
  const box = $('.manual-copy', dialog);
  const area = $('textarea', box);
  area.value = text;
  box.hidden = false;
  if (!dialog.open) dialog.showModal();
  area.focus();
  area.select();
}

// 並びは♡を押した順。シートの重複行は同じ key なので 1 曲にまとまる。シートから消えた曲は数えない
function favoriteSongs() {
  const byKey = new Map(songs.map(song => [song.key, song]));
  return [...favorites].map(key => byKey.get(key)).filter(Boolean);
}

function renderRequestBar() {
  const count = favorites.size ? favoriteSongs().length : 0;
  $('#requestBar').hidden = count === 0;
  $('#requestCount').textContent = `${count}曲`;
}

function describeSharedList() {
  const labels = [
    $('#searchBox').value.trim(),
    ...state.genres,
    ...state.artists,
    ...state.works,
    ...(state.specials.has('new') ? ['NEW'] : []),
  ].filter(Boolean).map(text => `「${text}」`);
  // お気に入りはリンクに入らないので、受け取る人に見える曲数は fav を無視して数える
  const count = songs.filter(song => matches(song, 'fav')).length;
  return labels.length ? `${labels.join('')}の${count}曲` : `全${songs.length}曲`;
}

function openShare() {
  const base = new URL(location.href);
  base.search = '';
  base.hash = '';
  shareLink = buildUrl(base.href, $('#searchBox').value);
  const post = new URL('https://x.com/intent/post');
  // url で渡すと文のすぐ後ろに続いてしまうので、本文に入れてリンクだけの行にする
  const summary = describeSharedList();
  post.searchParams.set('text', `しゅしゅの歌える楽曲リスト\n${summary}\n${shareLink}`);
  $('#shareSummary').textContent = summary;
  $('#shareFavNote').hidden = !state.specials.has('fav');
  $('.manual-copy', shareDialog).hidden = true;
  $('#sharePost').href = post.href;
  shareDialog.showModal();
}

// お気に入りの引き継ぎ。曲名のままだとリンクが長すぎるので、1 曲を shortCode の 7 文字にする
function buildMoveLink() {
  const url = new URL(location.href);
  url.search = '';
  url.hash = `fav=${favoriteSongs().map(song => shortCode(song.key)).join('')}`;
  return url.href;
}

// 引き継ぎリンクで開かれていたら、足してよいか確かめる。他人が配ったリンクで勝手に♡が増えないようにする
function offerImport() {
  const match = location.hash.match(/^#fav=([0-9a-z]+)$/);
  if (!match) return;
  // 再読み込みのたびに聞かないよう、一度聞いたらアドレスから消す
  history.replaceState(history.state, '', location.pathname + location.search);
  const codes = match[1].match(/.{7}/g) ?? [];
  const byCode = new Map(songs.map(song => [shortCode(song.key), song]));
  const found = codes.map(code => byCode.get(code)).filter(Boolean);
  importSongs = found.filter(song => !favorites.has(song.key));
  if (importSongs.length === 0) {
    showToast(found.length ? 'すべてお気に入りに入っています' : '引き継げる曲がありませんでした');
    return;
  }
  const missing = codes.length - found.length;
  $('#importSummary').textContent = `${importSongs.length}曲をこのブラウザのお気に入りに追加しますか？`
    + (missing ? `（${missing}曲は今のリストにありません）` : '');
  if (!importDialog.open) importDialog.showModal();
}

function addImported() {
  for (const song of importSongs) favorites.add(song.key);
  saveFavorites();
  for (const song of songs) {
    if (song.element) $('.fav-button', song.element).ariaPressed = String(favorites.has(song.key));
  }
  importDialog.close();
  render();
  showToast(`${importSongs.length}曲をお気に入りに追加しました`);
}

function pickRandom() {
  const pool = matched.length > 1 ? matched.filter(song => song !== lastRandom) : matched;
  lastRandom = pool[Math.floor(Math.random() * pool.length)];
  $('#randomCard').replaceChildren(createSongCard(lastRandom));
}

function bindActions() {
  $('#randomBtn').addEventListener('click', () => {
    lastRandom = null;
    pickRandom();
    randomDialog.showModal();
  });
  $('#randomAgain').addEventListener('click', pickRandom);
  $('#shareBtn').addEventListener('click', openShare);
  $('#shareCopy').addEventListener('click', () => copyOrReveal(shareLink, shareDialog, 'リンクをコピーしました'));
  $('#requestCopy').addEventListener('click', () => {
    const lines = favoriteSongs().map(song => `・${song.title}${song.artist ? ` / ${song.artist}` : ''}`);
    copyOrReveal(lines.join('\n'), manualDialog, `${lines.length}曲をコピーしました`);
  });
  $('#moveBtn').addEventListener('click', () => {
    $('.manual-copy', moveDialog).hidden = true;
    moveDialog.showModal();
  });
  $('#moveCopy').addEventListener('click', () => copyOrReveal(buildMoveLink(), moveDialog, '引き継ぎリンクをコピーしました'));
  $('#importAdd').addEventListener('click', addImported);
  // すでに開いているページに引き継ぎリンクを貼ると、再読み込みされずハッシュだけが変わる
  window.addEventListener('hashchange', () => { if (songs.length) offerImport(); });
  for (const button of document.querySelectorAll('.dialog-close')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }
}

// ---------- 起動 ----------

function readCache() {
  try {
    return localStorage.getItem(CSV_CACHE_KEY);
  } catch {
    return null;
  }
}

function writeCache(text) {
  try {
    localStorage.setItem(CSV_CACHE_KEY, text);
  } catch {
    // 保存できなくても、開いている間は読み込んだリストを使える
  }
}

async function fetchCsv(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

// 予備は古いことがあるので、前回のリストとしては保存しない
async function applyBackup() {
  try {
    return applyCsv(await fetchCsv(BACKUP_CSV_URL));
  } catch (error) {
    console.error(error);
    return false;
  }
}

// 並び順は render() が compareSongs で決める。ここではスプレッドシートの順のまま持つ。
// 1 曲も読めない CSV（エラーページなど）は採用せず false を返す
function applyCsv(text) {
  const next = parseCSV(text).map(toSong).filter(song => song.title);
  if (next.length === 0) return false;
  // 差し替えで中身が変わっていない曲はカードを使い回す。作り直すと高さの見積もりが狂い、スクロール位置がずれる
  const previous = new Map(songs.map(song => [song.key, song]));
  for (const song of next) {
    const before = previous.get(song.key);
    previous.delete(song.key); // 同じ曲の重複行が 1 枚のカードを取り合わないように
    if (before?.element && before.work === song.work && before.genre === song.genre && before.isNew === song.isNew) {
      song.element = before.element;
    }
  }
  songs = next;
  resolveUrlParams();
  csvText = text;
  lastUpdated = songs.reduce((max, song) => (song.updated && (!max || song.updated > max) ? song.updated : max), null);
  randomDialog.close(); // 開いたままだと差し替え前の曲を持っている
  renderGenreTags();
  for (const facet of facets) facet.populate();
  $('#shareBtn').disabled = false;
  // 読んでいる途中で差し替わっても、位置を先頭へ戻さない。画面の一番上にあったカードを同じ高さへ戻す
  const scrollY = window.scrollY;
  const anchor = matched.slice(0, shownCount).find(song => song.element.getBoundingClientRect().bottom > 0);
  const anchorTop = anchor?.element.getBoundingClientRect().top;
  render({ keepShown: true });
  window.scrollTo(0, scrollY);
  const kept = anchor && songs.find(song => song.key === anchor.key)?.element;
  if (kept?.isConnected) window.scrollBy(0, kept.getBoundingClientRect().top - anchorTop);
  $('#songsList').ariaBusy = 'false';
  return true;
}

function showLoadError() {
  $('#resultCount').textContent = '曲リストを読み込めませんでした';
  $('#songsList').hidden = true;
  $('#songsList').ariaBusy = 'false';
  const retry = el('button', { type: 'button', className: 'pill', textContent: 'もう一度読み込む' });
  retry.addEventListener('click', start, { once: true });
  const empty = $('#emptyState');
  empty.replaceChildren(el('p', { textContent: '通信状況を確認して、もう一度お試しください。' }), retry);
  empty.hidden = false;
}

async function start() {
  $('#emptyState').hidden = true;
  const cached = readCache();
  // 前回の CSV が残っていれば先に見せ、通信は裏で行う
  const showingCache = cached !== null && applyCsv(cached);
  if (!showingCache) {
    $('#resultCount').textContent = '読み込み中…';
    $('#songsList').ariaBusy = 'true';
  }
  try {
    // ブラウザや Google 側に残った古い CSV を使わないよう、毎回違う URL で取りに行く
    const text = await fetchCsv(`${SONGS_CSV_URL}&t=${Date.now()}`, { cache: 'no-store' });
    if (text !== csvText) {
      if (!applyCsv(text)) throw new Error('曲が1曲もありません');
      writeCache(text);
    }
    staleNotice = false;
  } catch (error) {
    console.error(error);
    if (!showingCache && !(await applyBackup())) {
      showLoadError();
      return;
    }
    staleNotice = true;
  }
  renderNote();
  if (unresolvedParams.length) showToast('リンクの条件の一部は、今のリストにありません');
  offerImport(); // 保存してあった古いリストでは新しい曲を見つけられないので、取り直した後に行う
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
bindActions();
readUrlState();
composeBackground();
start();
