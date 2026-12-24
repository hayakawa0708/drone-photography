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

const airportsSource = '\n' + /const AIRPORTS\s*=\s*\[[\s\S]*?\n\];/.exec(html)[0] + '\n' + /const OUTER_SURFACE=[\s\S]*?const OUTER_REACH_METERS=\d+;/.exec(html)[0] + '\n';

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
    + "const TARGET_AIRPORT_CHECK_METERS=7000,AIRPORTS=[{name:'中間空港',lat:35.68,lon:139.77,major:true}];"
    + 'function invalidateResult(){}' + extract('targetLimit') + extract('addRoutePoint') + extract('routeNearestAirports') + extract('updateRouteInfo') + extract('clearRoute'), ctx);
  await ctx.addRoutePoint(LAT, 139.755);
  await ctx.addRoutePoint(LAT, 139.785);
  const text = els['route-info'].textContent;
  check('ルート表示: DIDを通る区間を警告', text.includes('DIDを通る区間 1か所') && !text.includes('DID内経由点'));
  check('ルート表示: 途中の空港も警告', text.includes('🔴 中間空港'));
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
  const e = ctx.fetchWeather(35, 139);
  waits[4].res({ ok: true, json: async () => ({ current: { wind_speed_10m: 1, wind_gusts_10m: 2, temperature_2m: 0, relative_humidity_2m: 99, visibility: 0, weather_code: 67, wind_direction_10m: 0 } }) }); await e;
  const fog = els['weather-body'].innerHTML;
  check('天気: 視程0mと着氷性の雨を注意として出す', fog.includes('視程0m') && fog.includes('強い着氷性の雨') && !fog.includes('✓ 飛行可能'));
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
    Date, setTimeout: () => {},
  });
  vm.runInContext(extract('localYmd') + extract('downloadBlob') + extract('buildCSV'), ctx);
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
    clearPilotForm: () => calls.push('clear'), invalidateResult() {}, loadPilot: () => calls.push('load'),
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

// ⅡAの包括申請判定（夜間・目視外・30m未満を含む）は scenario_check.mjs で実際に動かして確かめる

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

// ---------- 壊れた保存データを上書きで失わない・エクスポート（D8〜D11。2026-12-22） ----------
{
  const store = new Map([['log', '[{"id":1,'], ['pilot', '{"name":"A"}']]);
  const alerts = []; const files = []; const timers = []; let revoked = 0;
  const fields = { 'log-date': { value: '' }, 'log-from': { value: '' } };
  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : ['2026-12-22T00:30:00+09:00'])); }
  }
  const ctx = vm.createContext({
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    alert: m => alerts.push(m), Date: FakeDate, renderExportStatus() {},
    Blob: class { constructor(p) { this.text = p.join(''); } },
    URL: { createObjectURL: b => { files.push({ text: b.text }); return 'blob:x'; }, revokeObjectURL: () => { revoked++; } },
    setTimeout: (f, ms) => timers.push(ms),
    document: {
      getElementById: id => fields[id] || null, body: { appendChild() {}, removeChild() {} },
      createElement: () => ({ set download(v) { files[files.length - 1].name = v; }, click() {} }),
    },
  });
  vm.runInContext("const PILOT_KEY='pilot',LOG_KEY='log',PF_KEY='pf',HIST_KEY='hist',LAST_EXPORT_KEY='last',BROKEN_SUFFIX='_broken';"
    + 'const autoFilled={};' + ['isPlainObject', 'storeItem', 'readStored', 'getPilot', 'getLogs', 'saveLogs', 'localYmd', 'downloadBlob', 'exportAllData', 'prefillFlightLog'].map(extract).join('\n'), ctx);
  ctx.exportAllData();
  check('壊れたままのエクスポートは済みと記録しない', !store.has('last') && JSON.parse(files[0].text).unreadable.log === '[{"id":1,');
  check('壊れた記録は空として読み、控えを残して知らせる', ctx.getLogs().length === 0 && store.get('log_broken') === '[{"id":1,' && alerts.length === 2);
  ctx.getLogs();
  check('同じ内容では何度も知らせない', alerts.length === 2);
  ctx.saveLogs([{ id: 2 }]);
  ctx.exportAllData();
  const second = JSON.parse(files[1].text);
  check('記録を足した後も、壊れた元の内容がエクスポートに入る', second.flightLog.length === 1 && second.unreadable.log === '[{"id":1,' && store.has('last'));
  check('正常なデータはそのまま読む', ctx.getPilot().name === 'A');
  check('ファイル名は手元の日付（UTCの前日にならない）', files[1].name === 'drone_checker_backup_' + ctx.localYmd(new FakeDate()) + '.json'
    && ctx.localYmd({ getFullYear: () => 2026, getMonth: () => 0, getDate: () => 5 }) === '2026-01-05');
  check('ダウンロード直後にURLを破棄しない', revoked === 0 && timers.every(ms => ms >= 10000));
  ctx.prefillFlightLog('2026-12-25T10:30', '東京', '', '');
  check('飛行記録の日付欄には年月日だけ入れる', fields['log-date'].value === '2026-12-25');
}

// ---------- 地点を変えたら前の判定結果を隠す（D6） ----------
{
  const els = {};
  const ctx = vm.createContext({
    document: { getElementById: id => (els[id] ||= { style: {} }) },
    setMapPin() {}, checkDID() {}, checkAirports() {}, fetchWeather() {}, updateStepGuide() {},
  });
  vm.runInContext('let geocodeSeq=0,placeLabel,addressEdited,locGen=0,geoLat,geoLon,autoDID,nearestAP,majorAP,currentPref,currentCity,cityHallData,didCheckPromise;' + extract('coordLabel') + extract('setLocation'), ctx);
  els['result-area'] = { style: { display: 'block' } };
  ctx.setLocation(35, 139);
  check('地点を変えると前の判定結果が消える', els['result-area'].style.display === 'none');
}

// ---------- 判定全体を動かす: 保険の満了・DID未確認の申請先（D5・D7） ----------
async function judge({ pilot = null, did = false, on = [], date = '2026-12-25T10:30', altitude = '50', major = null, route = [], routeFlags = [], edited = false, alerts = [] }) {
  const els = {};
  const values = { 'flight-date': date, altitude, address: '東京都' };
  const el = id => (els[id] ||= { style: {}, value: values[id] || '', innerHTML: '', textContent: '', scrollIntoView() {} });
  const ctx = vm.createContext({
    document: { getElementById: el, querySelector: s => ({ classList: { contains: () => on.some(x => s.includes('"' + x + '"')) } }) },
    alert(m) { alerts.push(m); }, confirm(m) { alerts.push(m); return false; }, setTimeout: () => 0, encodeURIComponent, getPilot: () => pilot,
    updateStepGuide() {}, saveHistory() {}, prefillFlightLog() {},
  });
  vm.runInContext(`let locGen=0,geoLat=35,geoLon=139,autoDID=${did},didCheckPromise=null,currentCity='千代田区',currentPref='東京都',placeLabel='東京都',
    cityHallData={lat:35,lon:139,name:'区役所',address:'東京都',tel:''},nearestAP=${JSON.stringify(major)},majorAP=${JSON.stringify(major)},addressEdited=${edited},routePoints=${JSON.stringify(route)},routeDIDFlags=${JSON.stringify(routeFlags)},routeSegFlags=[];
    const TARGET_FACILITY_BUFFER_METERS=1000,TARGET_AIRPORT_CHECK_METERS=7000;` + airportsSource
    + ['esc', 'isExpiredOn', 'cv', 'haversine', 'targetLimit', 'outerLimitAltitude', 'outerSurfaceNear', 'judgePoints', 'maxElevation', 'routeSamples', 'routeNearestAirports', 'routeAirspace', 'sunTimes', 'hhmm', 'nightStatus', 'analyze'].map(extract).join('\n'), ctx);
  await ctx.analyze();
  return el('result-inner').innerHTML;
}
{
  const insured = expiry => ({ chk_insurance: true, ins: '損保A', 'ins-expiry': expiry });
  const expired = await judge({ pilot: insured('2026-12-24'), on: ['night'] });
  check('判定: 飛行日に保険が切れていれば知らせる', expired.includes('保険の満了日を過ぎています（2026-12-24）') && expired.includes('※満了日（2026-12-24）'));
  const valid = await judge({ pilot: insured('2026-12-25'), on: ['night'] });
  check('判定: 満了日当日までは加入済み', !valid.includes('保険の満了日を過ぎています') && !valid.includes('加入を強く推奨'));
  check('判定: 保険未登録の特定飛行には加入をすすめる', (await judge({ on: ['night'] })).includes('加入を強く推奨'));
  const unknown = await judge({ did: null });
  check('判定: DID未確認ならDID内だった場合の申請先を出す', unknown.includes('DID（人口集中地区）内だった場合の飛行') && unknown.includes('（DID内だった場合） ↗'));
  const outside = await judge({ did: false });
  check('判定: DID外なら出さない', !outside.includes('内だった場合') && !outside.includes('DIPS2.0 で申請する'));
}

// ---------- 2026-12-23 いちから点検 ----------
{
  const sun = vm.createContext({});
  vm.runInContext(['sunTimes', 'hhmm', 'nightStatus'].map(extract).join('\n'), sun);
  // 国立天文台の各地のこよみ（東京 35.6581,139.7414）: 2026-06-21 4:25/19:00、2026-12-22 6:47/16:32
  const close = (got, want) => Math.abs(got - want) <= 2;
  const june = sun.sunTimes('2026-06-21', 35.6581, 139.7414), dec = sun.sunTimes('2026-12-22', 35.6581, 139.7414);
  check('日の出入り: 夏至・冬至の東京が2分以内', close(june.sunrise, 265) && close(june.sunset, 1140) && close(dec.sunrise, 407) && close(dec.sunset, 992));
  check('夜間: 日没後と日出前だけ', sun.nightStatus('2026-12-22T17:00', 35.66, 139.74).night && sun.nightStatus('2026-12-22T06:00', 35.66, 139.74).night && !sun.nightStatus('2026-12-22T12:00', 35.66, 139.74).night);

  const dusk = await judge({ date: '2026-12-25T18:00' });
  check('判定: 日没後の予定は選んでいなくても夜間', dusk.includes('予定時刻は夜間') && dusk.includes('カテゴリー ⅡB') && dusk.includes('夜間飛行：DIPS2.0で承認申請が必要'));
  check('判定: 昼なら夜間にしない', !(await judge({})).includes('夜間'));
  check('判定: 日没30分前は注意', (await judge({ date: '2026-12-25T16:15' })).includes('日の入り（16:'));

  const cert = await judge({ pilot: { chk_cert2: true, 'chk_night-cert': true, 'chk_bvlos-cert': true }, on: ['night', 'bvlos'] });
  check('判定: 限定解除だけで対応可にしない', !cert.includes('対応可 ✓') && cert.includes('夜間飛行：機体認証がなければ') && cert.includes('目視外飛行：機体認証がなければ'));

  const river = await judge({ on: ['river'] });
  check('判定: 河川だけなら特定飛行にしない', river.includes('カテゴリー Ⅰ') && !river.includes('ⅡB') && river.includes('河川・湖沼・海岸：管理者への事前確認') && river.includes('別に必要です'));

  const narita = { name: '成田国際空港', lat: 35.76, lon: 140.38, major: true, dist: 3500 };
  const near = await judge({ major: narita, pilot: { 'chk_blanket-ap9k': true } });
  check('判定: 対象空港の近くは包括許可があっても見出しで止める', near.includes('⛔ 小型無人機等飛行禁止法の確認が先') && near.includes('成田国際空港 の近く'));
  check('判定: 重要施設は自動で見ていないと伝える', (await judge({})).includes('重要施設・ヘリポートの周辺でないことを確認'));

  const pts = [{ lat: 35, lon: 139 }, { lat: 35.01, lon: 139 }];
  check('判定: ルートがDIDを通れば特定飛行', (await judge({ route: pts, routeFlags: [false, true] })).includes('DID上空：'));
  check('判定: ルートのDID判定待ちは未確認扱い', (await judge({ route: pts, routeFlags: [false, 'pending'] })).includes('DID判定ができていません'));
  check('判定: ルートが空港に近づけば空港周辺', (await judge({ route: [{ lat: 35, lon: 139 }, { lat: 35.55, lon: 139.78 }], routeFlags: [false, false] })).includes('東京国際空港（羽田）'));

  check('判定: 飛行記録の義務は特定飛行だけ', (await judge({})).includes('飛行記録の作成・保存（カテゴリーⅠは任意') && (await judge({ on: ['night'] })).includes('飛行記録の作成・保存（特定飛行は必須'));

  let alerts = [];
  check('判定: 高度が空欄なら止める', (await judge({ altitude: '', alerts })) === '' && alerts[0].includes('飛行高度'));
  alerts = [];
  check('判定: 住所欄だけ書き換えたら確かめる', (await judge({ edited: true, alerts })) === '' && alerts[0].includes('前の地点'));

  const muni = vm.createContext({ window: {} });
  vm.runInContext(readFileSync(new URL('../vendor/gsi/muni.js', import.meta.url), 'utf8') + ['muniNames', 'townName'].map(extract).join('\n'), muni);
  check('市区町村名: コードから引く', muni.muniNames('01101').join() === '北海道,札幌市中央区' && muni.muniNames('13102').join() === '東京都,中央区' && muni.muniNames('99999').join() === ',');

  const store = { pf: JSON.stringify({ _date: '2026-12-22', a: true }) };
  const pf = vm.createContext({ PF_KEY: 'pf', localStorage: { getItem: k => store[k] ?? null } });
  vm.runInContext(['localYmd', 'isPlainObject', 'loadPreflight'].map(extract).join('\n'), pf);
  const today = pf.localYmd(new Date());
  check('飛行前チェック: 前の日のチェックは使わない', pf.loadPreflight().a === undefined);
  store.pf = JSON.stringify({ _date: today, a: true });
  check('飛行前チェック: 今日のチェックは残る', pf.loadPreflight().a === true);

  const f = {};
  const form = vm.createContext({ document: { getElementById: id => (f[id] ||= { value: '' }) }, getPilot: () => ({ kikai: 'JU1' }), getLogs: () => [{ kikai: 'JU1', date: '2026-12-01', totalTime: '1時間0分' }, { kikai: 'JU1', date: '2026-10-01', totalTime: '0時間30分' }] });
  vm.runInContext('const autoFilled={};' + ['prefillFlightLog', 'parseTotalTimeToMinutes', 'formatMinutesToTotalTime', 'autoFillTotalTime'].map(extract).join('\n'), form);
  form.prefillFlightLog('', 'A公園', '空撮', '夜間飛行');
  f['log-to'].value = '手入力の場所';
  form.prefillFlightLog('', 'B公園', '空撮', '');
  check('飛行記録: 自動入力は新しい地点に変わり、手入力は残る', f['log-from'].value === 'B公園' && f['log-to'].value === '手入力の場所' && f['log-special'].value === '');
  f.d = { value: '10' }; form.autoFillTotalTime('d', 't'); f.d.value = '20'; form.autoFillTotalTime('d', 't');
  const auto = f.t.value; f.t.value = '9時間0分'; form.autoFillTotalTime('d', 't');
  f.t.value = ''; f['log-date'].value = '2026-11-01'; form.autoFillTotalTime('d', 't');
  check('飛行記録: 過去の飛行は、その前の記録に足す', f.t.value === '0時間50分');
  f.t.value = '9時間0分';
  check('飛行記録: 総飛行時間は計算し直し、手入力は残す', auto === '1時間20分' && f.t.value === '9時間0分');
}

// ---------- スポット一覧（20件ずつ・近い順。2026-12-24） ----------
{
  const els = {};
  const el = id => (els[id] ||= { style: {}, value: '', innerHTML: '', textContent: '', scrollIntoView() { this.seen = true; } });
  const ctx = vm.createContext({ document: { getElementById: el }, console });
  vm.runInContext(
    'const SPOTS=' + /const SPOTS = (\[[\s\S]*?\n\]);/.exec(html)[1] + ';' +
    "let geoLat=null,geoLon=null,spotsCatFilter='',spotsDiffFilter='';const SPOTS_PAGE=20;let spotsFiltered=[],spotsShown=SPOTS_PAGE;" +
    'function renderSpotMarkers(s){markers=s.length;} var markers=0;' +
    ['esc', 'haversine', 'diffLabel', 'filterSpots', 'sortSpotsByDistance', 'showMoreSpots', 'revealSpotCard', 'renderSpotCards'].map(extract).join('\n'), ctx);
  const cards = () => (el('spots-grid').innerHTML.match(/id="scard-/g) || []).length;
  const run = code => vm.runInContext(code, ctx);
  const total = run('SPOTS.length');
  run('filterSpots()');
  check('スポット: 最初は20件だけ、地図の印は全件', cards() === 20 && run('markers') === total && el('spots-more').style.display === 'block');
  run('showMoreSpots()');
  check('スポット: 押すと20件増える', cards() === 40 && el('spots-more').textContent.includes('残り' + (total - 40) + '件'));
  run('revealSpotCard(SPOTS[SPOTS.length-1].id)');
  check('スポット: まだ出ていない地図の印を押すと、そこまで広がる', cards() === total && el('spots-more').style.display === 'none');
  run('geoLat=35.4437;geoLon=139.638;filterSpots()');
  const d = run('spotsFiltered.map(s=>s.dist)');
  check('スポット: 決めた場所から近い順', cards() === 20 && d.every((x, i) => i === 0 || d[i - 1] <= x) && d[0] < 100 && el('spots-count').textContent.includes('近い順'));
  run("document.getElementById('spots-pref-select').value='存在しない県';filterSpots()");
  check('スポット: 0件なら「さらに表示」も出ない', cards() === 0 && el('spots-more').style.display === 'none');
}

let fail = 0;
for (const r of results) { console.log((r.ok ? 'OK   ' : 'FAIL ') + r.name); if (!r.ok) fail++; }
console.log(`${results.length - fail}/${results.length} passed`);
process.exit(fail ? 1 : 0);
