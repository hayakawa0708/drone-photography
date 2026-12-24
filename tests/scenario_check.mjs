// 画面のスクリプト全体を Node 上で動かし、操作の順番どおりに確かめるテスト（2026-12-24 独立レビュー R29〜R41）。
// 引数に別のHTMLを渡すと、そのファイルで動かす（修正前のコードで失敗することの確認用）。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const file = process.argv[2] || new URL('../drone_checker.html', import.meta.url);
const html = readFileSync(file, 'utf8');
const src = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n');
const muni = readFileSync(new URL('../vendor/gsi/muni.js', import.meta.url), 'utf8');

function app({ pilot = null, on = [], did = false, date = '2026-12-25T12:00', alt = '50', elevation = 10, full = [], stored = {} } = {}) {
  const store = new Map(Object.entries(stored));
  if (pilot) store.set('drone_pilot_v2', JSON.stringify(pilot));
  const els = {}, alerts = [], searches = [], fetched = [];
  const chosen = new Set(on);
  const el = id => (els[id] ||= {
    id, style: {}, value: '', innerHTML: '', textContent: '', options: [], kids: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    scrollIntoView() {}, querySelector: () => el('_q'), closest: () => null, addEventListener() {},
    replaceChildren() { this.kids = []; }, appendChild(x) { this.kids.push(x); }, append(...x) { this.kids.push(...x); },
  });
  let made = 0;
  const layer = { addTo() { return this; }, bindTooltip() {}, on() {} };
  const state = { confirm: true, elevation };
  const reply = data => ({ ok: true, status: 200, json: async () => data });
  const ctx = vm.createContext({
    console, URL, Blob, Date, encodeURIComponent, setTimeout: () => 0,
    alert: m => alerts.push(m), confirm: m => { alerts.push(m); return state.confirm; },
    localStorage: {
      getItem: k => store.get(k) ?? null, removeItem: k => store.delete(k),
      setItem(k, v) { if (full.includes(k)) throw new Error('QuotaExceeded'); store.set(k, String(v)); },
    },
    fetch: async url => {
      fetched.push(url);
      if (url.includes('did2020')) { if (did === null) throw new Error('offline'); return did ? { ok: true, status: 200, blob: async () => ({}) } : { ok: false, status: 404 }; }
      if (url.includes('getelevation')) { if (state.elevation === null) throw new Error('offline'); return reply({ elevation: state.elevation }); }
      if (url.includes('reverse-geocoder')) return reply({ results: { muniCd: '13102', lv01Nm: '町名' } });
      if (url.includes('AddressSearch')) { if (!state.hold) return reply([]); return new Promise(r => searches.push(d => r(reply(d)))); }
      throw new Error('offline');
    },
    createImageBitmap: async () => { throw new Error('decode'); },
    document: {
      addEventListener() {}, getElementById: el, createElement: () => el('_new' + made++), querySelectorAll: () => [],
      querySelector: s => { const m = /data-id="([^"]+)"/.exec(s); return m ? { classList: { contains: () => chosen.has(m[1]), toggle() {} } } : null; },
    },
    L: { divIcon: () => ({}), marker: () => layer, polyline: () => layer },
    location: { protocol: 'https:', hostname: 'x', href: 'https://x.test/a.html' }, addEventListener() {}, scrollTo() {},
  });
  ctx.window = ctx;
  vm.runInContext(muni, ctx); vm.runInContext(src, ctx);
  vm.runInContext('map={addLayer(){},removeLayer(){},setView(){},getZoom:()=>13}', ctx);
  el('flight-date').value = date; el('altitude').value = alt;
  const run = c => vm.runInContext(c, ctx);
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
  const judge = async (lat, lon) => {
    if (lat) run(`setLocation(${lat},${lon})`);
    await run('analyze()'); await flush();
    return el('result-inner').innerHTML;
  };
  return { el, run, flush, judge, store, alerts, searches, state, chosen, fetched, shown: () => el('result-area').style.display === 'block',
    history: () => JSON.parse(store.get('drone_history_v4') || '[]') };
}

const results = [];
const check = async (name, fn) => { let ok = false, note = ''; try { ok = !!(await fn()); } catch (e) { note = ' (' + e.message + ')'; } results.push({ name: name + note, ok }); };
const head = h => (/cat-badge[^>]*>([^<]*)</.exec(h)?.[1] || '') + ' | ' + (/cat-desc">([^<]*)</.exec(h)?.[1] || '');
const ALL = { 'chk_blanket-did': true, 'chk_blanket-ap9k': true, 'chk_blanket-night': true, 'chk_blanket-bvlos': true, 'chk_blanket-close': true, 'chk_blanket-alt150': true };
const FIELD = [36.6, 138.9];  // 空港・基地から離れた場所
const NIGHT = '2026-12-25T18:00';

// ---------- R29 組み合わせ ----------
for (const [name, opt] of [['DID×夜間', { did: true, date: NIGHT }], ['夜間×目視外', { on: ['bvlos'], date: NIGHT }], ['DID×目視外', { did: true, on: ['bvlos'] }],
  ['DID未確認×夜間', { did: null, date: NIGHT }]]) {
  await check('R29 ' + name + 'は包括申請があっても「対応済み」にしない（見出し・項目・申請先・流れ）', async () => {
    const h = await app({ pilot: ALL, ...opt }).judge(...FIELD);
    return h.includes('包括申請があっても飛べない組み合わせ') && !h.includes('対応済み') && !h.includes('包括申請取得済み') && h.includes('許可・承認申請が必要です') && h.includes('許可書の受領と携帯');
  });
}
await check('R29 ⅡA（空港の近く）でも組み合わせを見る', async () => {
  const h = await app({ pilot: ALL, on: ['bvlos'], date: NIGHT }).judge(37.2931, 136.9619);
  return head(h).includes('ⅡA') && !head(h).includes('対応済み') && h.includes('9km圏内：包括申請で対応済み');
});
await check('R29 1つだけなら、これまでどおり対応済み', async () => {
  for (const opt of [{ did: true }, { date: NIGHT }, { on: ['bvlos'] }, { did: true, on: ['close'] }]) {
    const h = await app({ pilot: ALL, ...opt }).judge(...FIELD);
    if (!head(h).includes('対応済み') || h.includes('飛べない組み合わせ')) return false;
  }
  return true;
});
await check('R29 包括に入っていない30m未満があれば対応済みにしない', async () => !head(await app({ pilot: { ...ALL, 'chk_blanket-close': false }, on: ['close'], date: NIGHT }).judge(...FIELD)).includes('対応済み'));
await check('R29 包括申請が無ければ、組み合わせの説明は出さない', async () => !(await app({ did: true, date: NIGHT }).judge(...FIELD)).includes('飛べない組み合わせ'));

// ---------- R30 9kmより外の高さ制限 ----------
await check('R30 宝満山は「該当しません」と言い切らない', async () => {
  const h = await app({ elevation: 818.6 }).judge(33.54, 130.5692);
  return head(h).includes('空港の高さ制限・要確認') && !head(h).includes('特定飛行に該当しません') && h.includes('標高は約819m') && h.includes('福岡空港の高さ制限にかかる場合');
});
await check('R30 同じ距離でも低い土地なら、これまでどおりカテゴリーⅠ', async () => head(await app({ elevation: 10 }).judge(33.54, 130.5692)).startsWith('カテゴリー Ⅰ |'));
await check('R30 標高が取れなければ要確認（0mとして扱わない）', async () => {
  const h = await app({ elevation: null }).judge(33.54, 130.5692);
  return head(h).includes('要確認') && h.includes('自動で調べられませんでした');
});
await check('R30 制限の無い場所では標高を調べない', async () => { const a = app(); await a.judge(...FIELD); return !a.fetched.some(u => u.includes('getelevation')); });
await check('R30 包括申請で対応済みのときも、高さ制限の確認を足す', async () => head(await app({ pilot: ALL, on: ['close'], elevation: 818 }).judge(33.54, 130.5692)).includes('福岡空港の高さ制限'));

// ---------- R31・R32・R33・R37 空港と基地 ----------
await check('R31 成田の北側は禁止法の確認で止める', async () => head(await app({ pilot: ALL }).judge(35.8133, 140.3775)).includes('⛔ 小型無人機等飛行禁止法'));
await check('R31 ルートが成田の北側を通っても止める', async () => {
  const a = app(); a.run(`setLocation(${FIELD});routeMode=true;addRoutePoint(35.8133,140.3775);addRoutePoint(35.8143,140.3775)`); await a.flush();
  return a.el('route-info').textContent.includes('🔴 成田') && head(await a.judge()).includes('⛔ 小型無人機等飛行禁止法');
});
await check('R32 大分県央飛行場の真上はⅡA', async () => head(await app().judge(33.0263, 131.5056)).includes('ⅡA'));
for (const [n, lat, lon] of [['入間', 35.8419, 139.411], ['横田', 35.7485, 139.348], ['嘉手納', 26.3517, 127.7694], ['三沢', 40.7031, 141.3678], ['小松', 36.3939, 136.4069], ['百里', 36.1811, 140.4153], ['岩国', 34.1463, 132.2472], ['美保', 35.4922, 133.236]])
  await check('R33 ' + n + 'の基地の上は、包括申請があっても見出しで止める', async () => { const h = await app({ pilot: ALL }).judge(lat, lon); return head(h).includes('⛔ 小型無人機等飛行禁止法') && head(h).includes('自衛隊・米軍の施設'); });
await check('R33 対象でない空港（富山）では止めない', async () => { const h = head(await app().judge(36.6483, 137.1875)); if (h.includes('⛔') || !h.includes('ⅡA')) throw new Error(h); return true; });
await check('R33 基地から離れれば止めない（入間から8km）', async () => !head(await app().judge(35.9139, 139.411)).includes('⛔'));
await check('R37 十勝飛行場の名前', async () => { const h = await app().judge(42.8905, 143.158); return h.includes('十勝飛行場') && !h.includes('とかち帯広空港'); });

// ---------- R34 住所の書き換え ----------
await check('R34 前の地点のまま判定したら、下書き・履歴・飛行記録も前の地点', async () => {
  const a = app(); a.run(`setLocation(${FIELD});reverseGeocode(${FIELD})`); await a.flush();
  a.el('address').value = '北海道札幌市'; a.run('addressEdited=true');
  const h = await a.judge();
  return !h.includes('北海道札幌市') && h.includes('東京都中央区町名') && a.history()[0].address === '東京都中央区町名' && a.el('log-from').value === '東京都中央区町名';
});
await check('R34 おすすめスポット・検索候補の名前が入る', async () => {
  const a = app(); await a.run("selectGeocodeCandidate({title:'候補の場所',lat:36.6,lon:138.9})"); await a.judge();
  return a.history()[0].address === '候補の場所';
});
await check('R34 住所の取得中に書き始めた文字を消さない', async () => {
  const a = app(); a.run(`setLocation(${FIELD});reverseGeocode(${FIELD})`); a.el('address').value = '入力中'; a.run('addressEdited=true'); await a.flush();
  return a.el('address').value === '入力中';
});

// ---------- R35 判定後の変更 ----------
for (const [n, code] of [['日時', "document.getElementById('flight-date').value='2026-12-25T19:00';onFlightDateChange()"], ['ルート', 'routeMode=true;addRoutePoint(35.55,139.77);addRoutePoint(35.56,139.78)'],
  ['チェック', "toggleChk({classList:{toggle(){}},closest:s=>s==='#tab-check'?{}:null})"], ['パイロット情報', 'savePilot()']])
  await check('R35 判定後に' + n + 'を変えると前の結果が消え、理由が出る。判定し直すと戻る', async () => {
    const a = app(); await a.judge(...FIELD); if (!a.shown()) return false;
    a.run(code); await a.flush();
    if (a.shown() || a.el('result-stale').style.display !== 'block') return false;
    await a.judge(); return a.shown() && a.el('result-stale').style.display === 'none';
  });
await check('R35 高度の欄も結果を消す', async () => /id="altitude"[^>]*oninput="invalidateResult\(\)/.test(html));
await check('R35 ルートを消したときも結果が消える', async () => {
  const a = app(); a.run(`setLocation(${FIELD});routeMode=true;addRoutePoint(36.6,138.9);addRoutePoint(36.601,138.9)`); await a.flush(); await a.judge();
  a.run('clearRoute()'); return !a.shown();
});
await check('R35 判定前の変更では案内を出さない', async () => { const a = app(); a.run('onFlightDateChange()'); return a.el('result-stale').style.display !== 'block'; });

// ---------- R36 日時の空欄 ----------
await check('R36 日時が空欄なら結果を出さず入力を求める', async () => { const a = app({ date: '' }); await a.judge(...FIELD); return !a.shown() && a.alerts.some(m => m.includes('飛行予定日時を入力')); });

// ---------- R38 リセット ----------
await check('R38 リセットで空港・地点名・案内が消える', async () => {
  const a = app(); await a.judge(35.5494, 139.7798); a.run('resetAll()');
  return a.run("nearestAP===null&&majorAP===null&&placeLabel===''&&typeof window.nearAP==='undefined'") && a.el('result-stale').style.display === 'none' && !a.shown();
});

// ---------- R39 履歴の条件 ----------
await check('R39 自動で夜間と判定したら履歴にも残る', async () => { const a = app({ date: NIGHT }); await a.judge(...FIELD); return a.history()[0].conds.includes('night'); });

// ---------- R40 保存の失敗 ----------
await check('R40 履歴を保存できなくても、結果と飛行記録の自動入力は最後まで動き、知らせる', async () => {
  const a = app({ full: ['drone_history_v4'] }); await a.judge(...FIELD);
  return a.shown() && a.el('log-from').value !== '' && a.alerts.some(m => m.includes('判定の履歴を保存できませんでした'));
});
await check('R40 飛行記録を保存できなければ、入力した内容を残して知らせる', async () => {
  const a = app({ full: ['drone_flightlog_v1'] });
  for (const [k, v] of Object.entries({ date: '2026-12-25', 'takeoff-time': '10:00', 'landing-time': '10:10', duration: '10', from: 'A', to: 'B', purpose: '空撮' })) a.el('log-' + k).value = v;
  a.run('addLogEntry()'); return a.el('log-from').value === 'A' && a.alerts.some(m => m.includes('飛行記録を保存できませんでした'));
});
await check('R40 パイロット情報を保存できなければ「保存しました」を出さない', async () => {
  const a = app({ full: ['drone_pilot_v2'] }); a.run('savePilot()'); return a.el('save-notice').style.display !== 'inline' && a.alerts.length === 1;
});
await check('R40 飛行前チェックを保存できなければ知らせる', async () => { const a = app({ full: ['drone_preflight_v1'] }); a.run("togglePF('pf_permit')"); return a.alerts.length === 1; });
await check('R40 履歴の中身が壊れていても判定できる', async () => { const a = app({ stored: { drone_history_v4: 'null' } }); await a.judge(...FIELD); return a.history().length === 1; });

// ---------- R41 検索の順番 ----------
const place = t => [{ geometry: { coordinates: [139, 35] }, properties: { title: t } }];
await check('R41 前の検索が後から届いても、新しい検索の候補が残る', async () => {
  const a = app(); a.state.hold = true;
  a.el('address').value = 'A'; const p1 = a.run('geocode()'); a.el('address').value = 'B'; const p2 = a.run('geocode()');
  a.searches[1](place('B地')); await p2; const before = a.el('geo-result').kids.length; const kids = a.el('geo-result').kids;
  a.searches[0](place('A地')); await p1; return before > 0 && a.el('geo-result').kids === kids;
});
await check('R41 検索中に地図で場所を決めたら、遅れた候補は出さない', async () => {
  const a = app(); a.state.hold = true; a.el('address').value = 'A'; const p = a.run('geocode()');
  a.run(`setLocation(${FIELD})`); a.searches[0](place('A地')); await p; return a.el('geo-result').kids.length === 0;
});

let fail = 0;
for (const r of results) { console.log((r.ok ? 'OK   ' : 'FAIL ') + r.name); if (!r.ok) fail++; }
console.log(`${results.length - fail}/${results.length} passed`);
process.exit(fail ? 1 : 0);
