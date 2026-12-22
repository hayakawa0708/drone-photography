// drone_checker.html の関数を取り出して Node 上で実際に動かす振る舞いテスト。
// test_static_security.py から呼ばれる。失敗があれば終了コード1。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'drone_checker.html'), 'utf8');

function extract(name) {
  const m = new RegExp('(async\\s+)?function\\s+' + name + '\\s*\\(').exec(html);
  if (!m) throw new Error('function not found: ' + name);
  let i = html.indexOf('{', html.indexOf(')', m.index));
  let depth = 0;
  for (let j = i; j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}' && --depth === 0) return html.slice(m.index, j + 1);
  }
  throw new Error('unbalanced: ' + name);
}

const results = [];
const check = (name, ok) => results.push({ name, ok: !!ok });

// ---------- インポート検証 ----------
{
  const ctx = vm.createContext({});
  vm.runInContext(extract('isPlainObject') + extract('validateBackupData'), ctx);
  const ok = d => { try { ctx.validateBackupData(d); return true; } catch { return false; } };
  const base = { exportedAt: '2026-11-16T00:00:00Z' };
  const log = (o = {}) => ({ id: 1, date: '2026-11-01', duration: 10, purpose: '空撮', ...o });
  check('正常なバックアップは通る', ok({ ...base, pilot: { name: 'A', chk_cert2: true }, flightLog: [log(), log({ id: 2 })], history: [{ date: 'x', catKey: 'c1', stopN: 0, warnN: 2 }] }));
  check('IDの重複は拒否', !ok({ ...base, flightLog: [log(), log()] }));
  check('日付が数値の記録は拒否', !ok({ ...base, flightLog: [log({ date: 42 })] }));
  check('飛行時間が文字列の記録は拒否', !ok({ ...base, flightLog: [log({ duration: '10' })] }));
  check('履歴の件数欄にHTMLは拒否', !ok({ ...base, history: [{ stopN: '<img src=x onerror=alert(1)>' }] }));
  check('履歴の件数欄が負数は拒否', !ok({ ...base, history: [{ stopN: -1 }] }));
  check('包括申請フラグが文字列"false"は拒否', !ok({ ...base, pilot: { 'chk_blanket-did': 'false' } }));
  check('操縦者がnullのバックアップは通る', ok({ ...base, pilot: null }));
}

// ---------- 履歴の件数表示 ----------
{
  const ctx = vm.createContext({});
  vm.runInContext(extract('histCount'), ctx);
  check('件数: 整数はそのまま', ctx.histCount(3) === '3');
  check('件数: HTML文字列は ? に置換', ctx.histCount('<b>') === '?');
}

// ---------- DID判定（タイル画像の色を読む） ----------
// painted(gx, gy): ズームzの全体画素座標で、塗られていれば true
const DID_FUNCS = ['loadDIDTile', 'didForPoints', 'getDIDStatusDetail', 'getDIDStatus', 'haversine', 'routeSamples', 'getSegmentDID'];
function didContext(fetchImpl, { decodable = true } = {}) {
  const ctx = vm.createContext({
    fetch: fetchImpl, Math, Map, Set, Promise, Uint8Array,
    createImageBitmap: async blob => { if (!decodable) throw new Error('decode'); return blob; },
    document: { createElement: () => {
      let img;
      return { getContext: () => ({ drawImage: i => { img = i; }, getImageData: () => ({ data: img.data }) }) };
    } },
  });
  vm.runInContext('const didTileCache=new Map();const ROUTE_SEGMENT_MAX_M=30000;' + DID_FUNCS.map(extract).join('\n'), ctx);
  return ctx;
}
function tileServer(painted, calls = []) {
  return async url => {
    calls.push(url);
    const [z, x, y] = url.match(/did2020\/(\d+)\/(\d+)\/(\d+)/).slice(1).map(Number);
    const data = new Uint8Array(65536 * 4);
    let any = false;
    for (let i = 0; i < 65536; i++) if (painted(x * 256 + i % 256, y * 256 + (i >> 8), z)) { data[i * 4 + 3] = 102; any = true; }
    return any ? { ok: true, status: 200, blob: async () => ({ data }) } : { ok: false, status: 404 };
  };
}
const gx = (lon, z) => (lon + 180) / 360 * 2 ** z * 256;
const LAT = 35.68, LON = 139.76;
const one = ctx => ctx.getDIDStatus(LAT, LON);
check('タイル500はDID不明(null)', (await one(didContext(async () => ({ ok: false, status: 500 })))) === null);
check('タイル404はDID外(false)', (await one(didContext(async () => ({ ok: false, status: 404 })))) === false);
check('通信例外はDID不明(null)', (await one(didContext(async () => { throw new Error('offline'); }))) === null);
check('塗られた地点はDID内', (await one(didContext(tileServer(() => true)))) === true);
check('同じタイルでも塗られていない地点はDID外（約100m東だけがDID）',
  (await one(didContext(tileServer((x, y, z) => x > gx(LON + 0.0011, z))))) === false);
{
  const ctx = didContext(tileServer(() => true), { decodable: false });
  const r = await ctx.getDIDStatusDetail(LAT, LON);
  check('画像を読めないときは「可能性あり」（DID外にしない）', r.did === true && r.source === 'tile');
}
{
  let down = true;
  const ctx = didContext(async () => { if (down) throw new Error('offline'); return { ok: false, status: 404 }; });
  const first = await one(ctx); down = false;
  check('通信失敗は覚えず、次は判定し直す', first === null && (await one(ctx)) === false);
}

// ---------- ルート: 経由点の間でDIDを横切る（2026-12-22 D3） ----------
{
  // 経度139.770〜139.7705（幅約45m）だけがDID。両端の経由点はDID外
  const band = (x, y, z) => x >= gx(139.770, z) && x <= gx(139.7705, z);
  const a = { lat: LAT, lon: 139.76 }, b = { lat: LAT, lon: 139.78 };
  const calls = [];
  const ctx = didContext(tileServer(band, calls));
  check('両端の経由点はDID外', (await ctx.getDIDStatus(a.lat, a.lon)) === false && (await ctx.getDIDStatus(b.lat, b.lon)) === false);
  check('途中で横切る区間はDIDあり', (await ctx.getSegmentDID(a, b)) === true);
  check('横切らない区間はDIDなし', (await ctx.getSegmentDID(a, { lat: LAT, lon: 139.765 })) === false);
  check('長すぎる区間は判定不可', (await ctx.getSegmentDID(a, { lat: LAT, lon: 141 })) === null);
  check('通信量が増えすぎない（2kmの区間で20枚以内）', calls.length <= 20);
}
{
  // 画面の表示まで通して確かめる（空港は途中のいちばん近い点で判定する）
  const els = {}; const el = id => (els[id] ||= { textContent: '' });
  const layer = { addTo() { return this; }, bindTooltip() {} };
  const ctx = didContext(tileServer((x, y, z) => x >= gx(139.770, z) && x <= gx(139.7705, z)));
  Object.assign(ctx, { L: { divIcon: () => ({}), marker: () => layer, polyline: () => layer }, map: { removeLayer() {} } });
  ctx.document.getElementById = el;
  vm.runInContext("let routeMode=true,routePoints=[],routePolyline=null,routeMarkers=[],routeDIDFlags=[],routeSegFlags=[],routeGen=0;"
    + "const TARGET_FACILITY_BUFFER_METERS=1000,AIRPORTS=[{name:'中間空港',lat:35.68,lon:139.77,major:true}];"
    + extract('addRoutePoint') + extract('updateRouteInfo') + extract('clearRoute'), ctx);
  await ctx.addRoutePoint(LAT, 139.755);
  await ctx.addRoutePoint(LAT, 139.785);
  const text = els['route-info'].textContent;
  check('ルート表示: DIDを通る区間を警告', text.includes('DIDを通る区間 1か所') && !text.includes('DID内経由点'));
  check('ルート表示: 途中の空港も警告', text.includes('中間空港 1km簡易目安内'));
  const late = ctx.addRoutePoint(LAT, 139.79);
  ctx.clearRoute(); await late;
  check('消したルートの結果は入らない', vm.runInContext('routeSegFlags.length===0&&routeDIDFlags.length===0', ctx));
}

// ---------- 天気: 遅れて届いた前の地点の結果を捨てる（2026-12-22 D2） ----------
{
  const els = {}; const el = id => (els[id] ||= { style: {}, value: '', textContent: '', innerHTML: '', querySelector: () => ({}) });
  const waits = [];
  const ctx = vm.createContext({ document: { getElementById: el }, fetch: () => new Promise((res, rej) => waits.push({ res, rej })), Date, esc: s => String(s) });
  vm.runInContext('let weatherSeq=0;' + extract('fetchWeather') + extract('wItem'), ctx);
  const reply = temp => ({ ok: true, json: async () => ({ current: { wind_speed_10m: 1, wind_gusts_10m: 2, temperature_2m: temp, relative_humidity_2m: 50, visibility: 9000, weather_code: 0, wind_direction_10m: 0 } }) });
  const a = ctx.fetchWeather(35, 139), b = ctx.fetchWeather(43, 141);
  waits[1].res(reply(7)); await b;
  waits[0].res(reply(25)); await a;
  check('天気: 後から選んだ地点の結果が残る', els['weather-body'].innerHTML.includes('7°C') && !els['weather-body'].innerHTML.includes('25°C'));
  const c = ctx.fetchWeather(35, 139), d2 = ctx.fetchWeather(43, 141);
  waits[3].res(reply(8)); await d2;
  waits[2].rej(new Error('timeout')); await c;
  check('天気: 前の地点の失敗表示で上書きしない', els['weather-body'].innerHTML.includes('8°C'));
}

// ---------- 古い地点のDID結果を捨てる ----------
{
  let resolveA;
  const badge = { className: '', textContent: '' };
  const ctx = vm.createContext({ document: { getElementById: () => badge } });
  vm.runInContext('var locGen=1, autoDID=null; var getDIDStatusDetail=()=>new Promise(r=>{resolveB=r});', ctx);
  vm.runInContext(extract('checkDID'), ctx);
  // 地点A（世代1）の判定中に地点B（世代2）へ移動 → Bは「DID内」→ その後Aの「DID外」が届く
  ctx.getDIDStatusDetail = () => new Promise(r => { resolveA = r; });
  const pA = ctx.checkDID(0, 0, 1);
  vm.runInContext('locGen=2', ctx);
  ctx.getDIDStatusDetail = async () => ({ did: true, source: 'pixel' });
  await ctx.checkDID(0, 0, 2);
  resolveA({ did: false, source: 'pixel' });
  await pA;
  check('古い地点の結果で上書きしない', vm.runInContext('autoDID', ctx) === true);
}

// ---------- CSVの数式対策 ----------
{
  let captured = '';
  const ctx = vm.createContext({
    Blob: class { constructor(parts) { captured = parts.join(''); } },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    document: { createElement: () => ({ click() {} }), body: { appendChild() {}, removeChild() {} } },
    Date,
  });
  vm.runInContext(extract('buildCSV'), ctx);
  ctx.buildCSV([{ date: '2026-11-01', note: '=HYPERLINK("x")', purpose: '+1', pilotName: '@a', duration: 10 }]);
  check('CSV: =で始まる備考は先頭に\'', captured.includes('"\'=HYPERLINK(""x"")"'));
  check('CSV: +と@も無害化', captured.includes('"\'+1"') && captured.includes('"\'@a"'));
  check('CSV: 数値の飛行時間はそのまま', captured.includes('"10"'));
}

// ---------- インポート途中の保存失敗で元に戻す ----------
async function runImport(data, quota) {
  const store = new Map([['pilot', '{"name":"旧"}'], ['log', '[]']]);
  const size = () => [...store.values()].reduce((s, v) => s + v.length, 0);
  const localStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      const old = store.get(k) || '';
      if (size() - old.length + v.length > quota) throw new Error('QuotaExceeded');
      store.set(k, v);
    },
    removeItem: k => store.delete(k),
  };
  const alerts = []; const calls = [];
  const el = () => ({ style: {}, textContent: '' });
  const ctx = vm.createContext({
    localStorage, alert: m => alerts.push(m), confirm: () => true, setTimeout,
    PILOT_KEY: 'pilot', LOG_KEY: 'log', PF_KEY: 'pf', HIST_KEY: 'hist', MAX_BACKUP_FILE_BYTES: 2e6,
    document: { getElementById: el },
    FileReader: class { readAsText() { this.onload({ target: { result: JSON.stringify(data) } }); } },
    clearPilotForm: () => calls.push('clear'), loadPilot: () => calls.push('load'),
    renderPilotSummary() {}, renderPreflight() {}, renderLogList() {},
  });
  vm.runInContext(extract('isPlainObject') + extract('validateBackupData') + extract('importAllData'), ctx);
  ctx.importAllData({ target: { files: [{ size: 10 }], value: 'x' } });
  return { store, alerts, calls };
}
{
  const base = { exportedAt: '2026-11-16T00:00:00Z' };
  // プロフィールは入るが、大きな飛行記録で容量不足になる
  const big = { ...base, pilot: { name: '新' }, flightLog: [{ id: 1, note: 'x'.repeat(500) }] };
  const r = await runImport(big, 200);
  check('保存失敗時は元のプロフィールに戻る', r.store.get('pilot') === '{"name":"旧"}' && r.store.get('log') === '[]');
  check('保存失敗時は「元のまま」と案内', r.alerts.some(a => a.includes('元のデータのまま')));
  const ok = await runImport({ ...base, pilot: { name: '新' } }, 10000);
  check('一部だけのプロフィールでも先に入力欄を全部消す', ok.calls.indexOf('clear') !== -1 && ok.calls.indexOf('clear') < ok.calls.lastIndexOf('load'));
}

// ---------- ⅡAの包括申請判定に夜間・目視外・30m未満も含める ----------
check('ⅡAの包括判定に夜間・目視外・30m未満', html.includes('(!night||blanketNight)&&(!bvlos||blanketBvlos)&&(!close||blanketClose);catDesc=_c2aCov'));

// ---------- Excel出力で $ を置換構文にしない ----------
check('Excel: 置換は関数で行う', /xml = xml\.replace\(pat, \(_m, style\) =>/.test(html));

// ---------- 最後のエクスポートの案内（2026-12-10 UX再点検6） ----------
{
  const ctx = vm.createContext({});
  vm.runInContext('const EXPORT_WARN_DAYS = 60;' + extract('exportReminder'), ctx);
  const now = new Date(2026, 11, 10, 12, 0);
  check('未エクスポート・データなしは何も出さない', ctx.exportReminder(null, false, now).text === '');
  const never = ctx.exportReminder(null, true, now);
  check('未エクスポート・データありは目立たせる', never.warn && never.text.includes('まだ一度も'));
  const recent = ctx.exportReminder(new Date(2026, 11, 10, 8, 0).toISOString(), true, now);
  check('今日のエクスポートは「今日」', !recent.warn && recent.text.includes('今日'));
  const old = ctx.exportReminder(new Date(2026, 8, 1).toISOString(), true, now);
  check('60日を超えたら目立たせる', old.warn && old.text.includes('100日前'));
  check('壊れた日時は未エクスポート扱い', ctx.exportReminder('x', true, now).warn);
}

// ---------- 機体登録・技能証明・包括許可の期限（2026-12-10） ----------
{
  const ctx = vm.createContext({});
  vm.runInContext(extract('isExpiredOn') + extract('buildExpiryItems'), ctx);
  check('期限: 当日はまだ有効', !ctx.isExpiredOn('2026-12-10', '2026-12-10'));
  check('期限: 前日なら期限切れ', ctx.isExpiredOn('2026-12-09', '2026-12-10'));
  check('期限: 未入力は期限切れ扱いしない', !ctx.isExpiredOn('', '2026-12-10') && !ctx.isExpiredOn(undefined, '2026-12-10'));
  check('期限: 不正な形式は期限切れ扱いしない', !ctx.isExpiredOn('<b>', '2026-12-10'));
  const items = ctx.buildExpiryItems({
    'reg-expiry': '2026-12-01',      // 9日過ぎ
    'cert-expiry': '2027-02-20',     // 72日後（90日以内）
    'blanket-expiry': '2027-03-01',  // 81日後（60日より先）
    'ins-expiry': '2027-01-05',      // 26日後
    'insp-date': '',
  }, '2026-12-10');
  const by = k => items.find(i => i.key === k);
  check('お知らせ: 機体登録の期限切れ', by('reg-expiry')?.status === 'expired' && by('reg-expiry').diffDays === -9);
  check('お知らせ: 技能証明は90日前から', by('cert-expiry')?.status === 'soon');
  check('お知らせ: 包括許可は60日より先なら出さない', !by('blanket-expiry'));
  check('お知らせ: 保険は30日以内で出す', by('ins-expiry')?.status === 'soon');
  check('お知らせ: 未入力は出さない', !by('insp-date'));
  check('お知らせ: 操縦者情報なしは空', ctx.buildExpiryItems(null, '2026-12-10').length === 0);
  check('判定: 期限切れの技能証明・包括許可を使わない',
    html.includes("const hasCert1=p&&!certExpired?!!p.chk_cert1:false") && html.includes('const bp=p&&!blanketExpired?p:null;'));
  check('判定: 技能証明が期限切れなら限定解除も使わない（申請書下書きに残さない）',
    html.includes("const hasNight=p&&!certExpired?!!p['chk_night-cert']:false,hasBvlos=p&&!certExpired?!!p['chk_bvlos-cert']:false;"));
}

// ---------- プロフィールのバッジに期限切れを出す（2026-12-10 Codexレビュー） ----------
{
  const box = { innerHTML: '' };
  let pilot = null;
  const ctx = vm.createContext({
    document: { getElementById: () => box },
    getPilot: () => pilot,
    esc: s => String(s),
  });
  vm.runInContext(extract('isExpiredOn') + extract('renderPilotSummary'), ctx);
  pilot = { name: 'A', chk_cert2: true, 'chk_night-cert': true, 'chk_blanket-did': true,
            'cert-expiry': '2000-01-01', 'blanket-expiry': '2000-01-01', 'reg-expiry': '2000-01-01' };
  ctx.renderPilotSummary();
  check('バッジ: 技能証明の期限切れを表示', box.innerHTML.includes('二等操縦士（期限切れ）') && box.innerHTML.includes('夜間限定解除（期限切れ）'));
  check('バッジ: 包括申請の期限切れを表示', box.innerHTML.includes('包括申請（期限切れ）') && !box.innerHTML.includes('包括申請済み'));
  check('バッジ: 機体登録の期限切れを表示', box.innerHTML.includes('機体登録（期限切れ）'));
  pilot = { name: 'A', chk_cert2: true, 'chk_blanket-did': true, 'cert-expiry': '2999-01-01', 'blanket-expiry': '2999-01-01' };
  ctx.renderPilotSummary();
  check('バッジ: 有効期限内は通常表示', box.innerHTML.includes('二等操縦士<') && box.innerHTML.includes('包括申請済み') && !box.innerHTML.includes('期限切れ'));
}

let fail = 0;
for (const r of results) { console.log((r.ok ? 'OK   ' : 'FAIL ') + r.name); if (!r.ok) fail++; }
console.log(`${results.length - fail}/${results.length} passed`);
process.exit(fail ? 1 : 0);
