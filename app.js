/* 헬톡버디 뷰어 — Supabase(읽기 전용 viewer 계정) → 추이 차트 + 하루 보기.
 *
 * 보안 메모: 데이터(특히 피클이가 쓴 자유 텍스트)는 절대 innerHTML로 넣지 않는다.
 * 모든 DOM은 h()로 만들고 텍스트는 textContent로만 들어간다.
 */
'use strict';

const cfg = window.HT_CONFIG;
const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
  auth: { persistSession: true, autoRefreshToken: true },
});

// ───────────────────────── 공통 헬퍼 ─────────────────────────
const $ = (id) => document.getElementById(id);

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style') Object.assign(el.style, v);
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const num = (v) => (v == null || v === '' ? null : Number(v));
const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (k, n) => { const d = parseKey(k); d.setDate(d.getDate() + n); return dateKey(d); };
const todayKey = () => dateKey(new Date());
const shortLabel = (k) => { const d = parseKey(k); return `${d.getMonth() + 1}/${d.getDate()}`; };
const weekday = (k) => '일월화수목금토'[parseKey(k).getDay()];
const hm = (iso) => { if (!iso) return '–'; const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtInt = (v) => (v == null ? '–' : Math.round(v).toLocaleString('ko-KR'));
const fmt1 = (v) => (v == null ? '–' : (Math.round(v * 10) / 10).toLocaleString('ko-KR'));
function fmtDur(min) {
  if (min == null) return '–';
  const m = Math.round(min);
  const hh = Math.floor(m / 60), mm = m % 60;
  return hh ? (mm ? `${hh}시간 ${mm}분` : `${hh}시간`) : `${mm}분`;
}
const signed = (v, digits = 1, unit = '') => {
  if (v == null) return '';
  const r = Math.round(v * 10 ** digits) / 10 ** digits;
  return `${r > 0 ? '+' : r < 0 ? '−' : '±'}${Math.abs(r).toLocaleString('ko-KR')}${unit}`;
};
const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
function setStatus(text) { $('status').textContent = text; }

// ───────────────────────── 데이터 ─────────────────────────
const TABLES = {
  daily_snapshots: { order: 'date' },
  sleep_logs: { order: 'date' },
  body_composition: { order: 'date' },
  exercise_sessions: { order: 'hc_start' },
  exercise_sets: { order: 'id' },
  meals: { order: 'date' },
  daily_notes: { order: 'date' },
};
const data = Object.fromEntries(Object.keys(TABLES).map((t) => [t, []]));
const byDate = (table) => {
  const m = new Map();
  for (const r of data[table]) m.set(r.date, r);
  return m;
};

async function fetchAll(table) {
  const pageSize = 1000;
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data: page, error } = await sb.from(table).select('*')
      .order(TABLES[table].order, { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

async function loadTables(tables = Object.keys(TABLES)) {
  const results = await Promise.all(tables.map(fetchAll));
  tables.forEach((t, i) => { data[t] = results[i]; });
  setStatus(`마지막 갱신 ${hm(new Date().toISOString())}`);
}

// ───────────────────────── 실시간 ─────────────────────────
let channel = null;
const pendingTables = new Set();
let reloadTimer = null;
function subscribeRealtime() {
  if (channel) return;
  channel = sb.channel('ht-viewer')
    .on('postgres_changes', { event: '*', schema: 'public' }, (payload) => {
      if (!TABLES[payload.table]) return;
      pendingTables.add(payload.table);
      clearTimeout(reloadTimer);
      reloadTimer = setTimeout(async () => {
        const tables = [...pendingTables];
        pendingTables.clear();
        try { await loadTables(tables); render(); } catch (e) { setStatus(`갱신 실패: ${e.message}`); }
      }, 1500);
    })
    .subscribe((status) => {
      const on = status === 'SUBSCRIBED';
      $('live-dot').classList.toggle('on', on);
      $('live-dot').title = on ? '실시간 연결됨 — 새 기록이 자동 반영돼요' : '실시간 연결 끊김';
    });
}

// ───────────────────────── 차트 공통 ─────────────────────────
const charts = [];
function destroyCharts() { while (charts.length) charts.pop().destroy(); }

function baseOptions({ stacked = false, yTitle, yMin, tooltipExtra } = {}) {
  const text2 = cssVar('--text-secondary');
  const grid = cssVar('--grid');
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: cssVar('--surface-1'),
        titleColor: cssVar('--text-primary'),
        bodyColor: cssVar('--text-primary'),
        footerColor: text2,
        borderColor: cssVar('--border'),
        borderWidth: 1,
        padding: 10,
        boxPadding: 4,
        usePointStyle: true,
        callbacks: tooltipExtra || {},
      },
    },
    scales: {
      x: {
        stacked,
        grid: { display: false },
        border: { color: grid },
        ticks: { color: text2, font: { size: 11 }, maxRotation: 0, autoSkip: true, autoSkipPadding: 10 },
      },
      y: {
        stacked,
        min: yMin,
        grid: { color: grid },
        border: { display: false },
        ticks: { color: text2, font: { size: 11 }, maxTicksLimit: 6 },
        title: yTitle ? { display: true, text: yTitle, color: text2, font: { size: 11 } } : undefined,
      },
    },
  };
}

function barDataset(label, values, color, { stacked = false } = {}) {
  return {
    type: 'bar', label, data: values, backgroundColor: color,
    borderColor: cssVar('--surface-1'),
    borderWidth: stacked ? { top: 2 } : 0,
    borderRadius: stacked ? 2 : { topLeft: 4, topRight: 4 },
    borderSkipped: stacked ? false : 'start',
    maxBarThickness: 26,
    categoryPercentage: 0.8, barPercentage: 0.9,
  };
}

function lineDataset(label, values, color, pointCount) {
  return {
    type: 'line', label, data: values, borderColor: color, backgroundColor: color,
    borderWidth: 2, cubicInterpolationMode: 'monotone', spanGaps: true,
    pointRadius: pointCount <= 40 ? 3 : 0, pointHoverRadius: 5,
    pointBorderColor: cssVar('--surface-1'), pointBorderWidth: 2,
  };
}

function legend(items) {
  return h('div', { class: 'legend' },
    items.map(([label, color]) => h('span', null, h('i', { style: { background: color } }), label)));
}

function table(headers, rows) {
  return h('div', { class: 'table-wrap' },
    h('table', null,
      h('thead', null, h('tr', null, headers.map((t) => h('th', { text: t })))),
      h('tbody', null, rows.map((r) => h('tr', null, r.map((c) => h('td', { text: c == null ? '–' : c })))))));
}

/**
 * 차트 카드. spec: { title, sub?, wide?, segs?: [{key,label}], seg?, build(segKey) → {chart?, legend?, table, empty?} }
 * 각 카드에 "표" 토글(접근성: 색이 아닌 수치로도 읽을 수 있게).
 */
function chartCard(spec) {
  let seg = spec.seg || spec.segs?.[0]?.key;
  let showTable = false;
  const body = h('div');
  const segWrap = spec.segs ? h('div', { class: 'seg', role: 'group' }) : null;
  const tableBtn = h('button', { class: 'link', text: '표로 보기' });
  const sub = h('p', { class: 'card-sub' });
  const card = h('article', { class: 'card' + (spec.wide ? ' wide' : '') },
    h('div', { class: 'card-head' }, h('h2', { text: spec.title }), h('div', { class: 'spacer' }), segWrap, tableBtn),
    sub, body);

  function draw() {
    if (segWrap) {
      segWrap.replaceChildren(...spec.segs.map((s) =>
        h('button', { class: s.key === seg ? 'active' : '', text: s.label, onclick: () => { seg = s.key; draw(); } })));
    }
    const out = spec.build(seg);
    sub.textContent = out.sub || spec.sub || '';
    sub.hidden = !sub.textContent;
    const old = charts.indexOf(card._chart);
    if (old >= 0) { charts[old].destroy(); charts.splice(old, 1); }
    card._chart = null;
    if (out.empty) {
      body.replaceChildren(h('div', { class: 'empty', text: out.empty }));
      tableBtn.hidden = true;
      return;
    }
    tableBtn.hidden = false;
    tableBtn.textContent = showTable ? '차트로 보기' : '표로 보기';
    if (showTable) {
      body.replaceChildren(table(out.table.headers, out.table.rows));
      return;
    }
    const canvas = h('canvas', { role: 'img', 'aria-label': `${spec.title} 차트` });
    body.replaceChildren(...[out.legend, h('div', { class: 'chart-box' }, canvas)].filter(Boolean));
    card._chart = new Chart(canvas, { type: 'bar', ...out.chart });
    charts.push(card._chart);
  }
  tableBtn.addEventListener('click', () => { showTable = !showTable; draw(); });
  card._draw = draw;
  return card;
}

// ───────────────────────── 기간·버킷 ─────────────────────────
let rangeDays = 30;

function rangeKeys() {
  const end = todayKey();
  let start;
  if (rangeDays === 0) {
    const firsts = ['daily_snapshots', 'sleep_logs', 'body_composition', 'meals']
      .map((t) => data[t][0]?.date).filter(Boolean).sort();
    start = firsts[0] || addDays(end, -29);
  } else {
    start = addDays(end, -(rangeDays - 1));
  }
  const keys = [];
  for (let k = start; k <= end; k = addDays(k, 1)) keys.push(k);
  return keys;
}

/** 일 단위(≤ 62일) 또는 주 단위(월요일 시작) 버킷. */
function buckets(keys, forceWeekly) {
  const weekly = forceWeekly ?? keys.length > 62;
  if (!weekly) return { weekly, list: keys.map((k) => ({ label: shortLabel(k), keys: [k], start: k })) };
  const list = [];
  let cur = null;
  for (const k of keys) {
    const dow = (parseKey(k).getDay() + 6) % 7; // 월=0
    if (!cur || dow === 0) { cur = { label: `${shortLabel(k)}~`, keys: [], start: k }; list.push(cur); }
    cur.keys.push(k);
  }
  return { weekly, list };
}

/** 버킷마다 값이 있는 날들의 평균(mode='avg') 또는 합(mode='sum'). */
function bucketValues(bk, getter, mode = 'avg') {
  return bk.list.map((b) => {
    const vals = b.keys.map(getter).filter((v) => v != null && !Number.isNaN(v));
    if (!vals.length) return null;
    const s = vals.reduce((a, c) => a + c, 0);
    return mode === 'sum' ? s : s / vals.length;
  });
}

// ───────────────────────── 파생 데이터 ─────────────────────────
function strengthBySession() {
  // session_hc_start → { date, sets[] }
  const m = new Map();
  for (const s of data.exercise_sets) {
    if (!m.has(s.session_hc_start)) m.set(s.session_hc_start, { date: s.date, sets: [] });
    m.get(s.session_hc_start).sets.push(s);
  }
  return m;
}
const isWork = (s) => !s.is_warmup;
const setVolume = (s) => (num(s.weight_kg) || 0) * (num(s.reps) || 0);

function mealsByDate() {
  const m = new Map();
  for (const r of data.meals) {
    if (!m.has(r.date)) m.set(r.date, []);
    m.get(r.date).push(r);
  }
  return m;
}
function mealTotals(list) {
  const t = { kcal: 0, carbs: 0, protein: 0, fat: 0, sugar: 0, hasKcal: false, hasMacro: false };
  for (const r of list) {
    if (num(r.kcal) != null) { t.kcal += num(r.kcal); t.hasKcal = true; }
    t.sugar += num(r.sugar_g) || 0;
    for (const [k, col] of [['carbs', 'carbs_g'], ['protein', 'protein_g'], ['fat', 'fat_g']]) {
      if (num(r[col]) != null) { t[k] += num(r[col]); t.hasMacro = true; }
    }
  }
  return t;
}

// ── 걷기 분리 ──
// 워치가 10분 이상 걸으면 자동으로 잡는 걷기(WALKING/'걷기')는 '운동'이 아니라 '활동'으로 본다.
// 캘린더 아이콘에서 걷기를 빼는 것과 같은 기준을 화면 전체(운동한 날·운동 차트·하루 보기)에 쓴다.
// 데이터는 그대로 두고 화면 분류만 바꾼다.
function isWalking(e) { return e?.activity_type === 'WALKING' || e?.label === '걷기'; }
function workoutsOf(snap) { return (snap?.exercises || []).filter((e) => !isWalking(e)); }
function walksOf(snap) { return (snap?.exercises || []).filter(isWalking); }
/** 실제 운동(걷기 제외 세션 또는 웨이트 기록)이 있는 날짜 집합. */
function workoutDaySet() {
  const days = new Set(data.exercise_sessions.map((x) => x.date));
  for (const r of data.daily_snapshots) if (workoutsOf(r).length) days.add(r.date);
  return days;
}

/** 운동/걷기 세션 한 줄: 이름 시각 / 시간 · kcal · km · 심박. */
function sessionRow(e) {
  const bits = [fmtDur(num(e.duration_minutes))];
  if (e.calories_kcal != null) bits.push(`${fmtInt(num(e.calories_kcal))}kcal`);
  if (e.distance_meters) bits.push(`${fmt1(num(e.distance_meters) / 1000)}km`);
  if (e.avg_heart_rate) bits.push(`평균 ${fmtInt(num(e.avg_heart_rate))}·최대 ${fmtInt(num(e.max_heart_rate))}bpm`);
  return h('div', { class: 'row' },
    h('span', { class: 'grow' },
      h('b', { text: e.label || e.activity_type }), ' ', h('span', { class: 'muted nowrap', text: `${hm(e.start)}–${hm(e.end)}` }),
      h('br'), h('span', { class: 'macro-line', text: bits.join(' · ') }),
      ...(isWalking(e) ? [] : [cardioLine(e)].filter(Boolean).flatMap((l) => [h('br'), l]))));
}

// ───────────────────────── 추이 탭 ─────────────────────────
function renderTrends() {
  const keys = rangeKeys();
  const inRange = (k) => k >= keys[0] && k <= keys[keys.length - 1];
  $('range-label').textContent = `${keys[0].replaceAll('-', '.')} ~ ${keys[keys.length - 1].replaceAll('-', '.')}`;

  const snaps = byDate('daily_snapshots');
  const sleep = byDate('sleep_logs');
  const body = data.body_composition.filter((r) => inRange(r.date));
  const meals = mealsByDate();

  // ── 핵심 수치
  const kpis = [];
  const bodyMetric = (field, label, unit, digits) => {
    const pts = body.filter((r) => num(r[field]) != null);
    if (!pts.length) return;
    const last = num(pts[pts.length - 1][field]);
    const diff = pts.length > 1 ? last - num(pts[0][field]) : null;
    kpis.push({ label, value: fmt1(last), unit, sub: diff == null ? `${shortLabel(pts[pts.length - 1].date)} 측정` : `기간 변화 ${signed(diff, digits, unit === '%' ? '%p' : unit)}` });
  };
  bodyMetric('weight_kg', '체중', 'kg', 1);
  bodyMetric('body_fat_percentage', '체지방률', '%', 1);
  bodyMetric('skeletal_muscle_mass_kg', '골격근량', 'kg', 1);
  const sleepMins = keys.map((k) => num(sleep.get(k)?.sleep_duration_minutes)).filter((v) => v);
  if (sleepMins.length) kpis.push({ label: '평균 수면', value: fmtDur(avg(sleepMins)), sub: `${sleepMins.length}일 기록` });
  const steps = keys.map((k) => num(snaps.get(k)?.total_steps)).filter((v) => v);
  if (steps.length) kpis.push({ label: '평균 걸음', value: fmtInt(avg(steps)), unit: '보', sub: `${steps.length}일 기록` });
  const workoutDays = workoutDaySet();
  const exDays = keys.filter((k) => workoutDays.has(k)).length;
  const strengthSessions = data.exercise_sessions.filter((s) => inRange(s.date)).length;
  kpis.push({ label: '운동한 날', value: String(exDays), unit: '일', sub: `웨이트 기록 ${strengthSessions}회` });
  const mealDays = keys.filter((k) => meals.has(k));
  if (mealDays.length) {
    const kc = mealDays.map((k) => mealTotals(meals.get(k))).filter((t) => t.hasKcal).map((t) => t.kcal);
    if (kc.length) kpis.push({ label: '평균 섭취', value: fmtInt(avg(kc)), unit: 'kcal', sub: `${kc.length}일 기록` });
  }
  $('kpis').replaceChildren(...kpis.map((k) => h('div', { class: 'kpi' },
    h('div', { class: 'label', text: k.label }),
    h('div', { class: 'value' }, k.value, k.unit ? h('small', { text: k.unit }) : null),
    h('div', { class: 'sub', text: k.sub || '' }))));

  // ── 차트 카드
  const cards = [];

  // 체성분
  cards.push(chartCard({
    title: '체성분',
    segs: [{ key: 'weight_kg', label: '체중' }, { key: 'body_fat_percentage', label: '체지방률' }, { key: 'skeletal_muscle_mass_kg', label: '골격근량' }],
    build(field) {
      const unit = field === 'body_fat_percentage' ? '%' : 'kg';
      const pts = body.filter((r) => num(r[field]) != null);
      if (!pts.length) return { empty: '이 기간엔 체성분 기록이 없어요.' };
      const vals = pts.map((r) => num(r[field]));
      const o = baseOptions({ tooltipExtra: { label: (c) => ` ${fmt1(c.parsed.y)}${unit}` } });
      const lo = Math.min(...vals), hi = Math.max(...vals), pad = Math.max(0.5, (hi - lo) * 0.25);
      o.scales.y.min = Math.floor(lo - pad); o.scales.y.max = Math.ceil(hi + pad);
      return {
        sub: `${pts.length}회 측정 · 단위 ${unit}`,
        chart: { data: { labels: pts.map((r) => shortLabel(r.date)), datasets: [lineDataset(unit, vals, cssVar('--series-1'), pts.length)] }, options: o },
        table: { headers: ['날짜', `값(${unit})`], rows: pts.map((r) => [r.date, fmt1(num(r[field]))]).reverse() },
      };
    },
  }));

  // 수면
  cards.push(chartCard({
    title: '수면',
    build() {
      const bk = buckets(keys);
      const stages = [['깊은', 'deep_minutes', '--deep'], ['얕은', 'light_minutes', '--light'], ['렘', 'rem_minutes', '--rem'], ['깸', 'awake_minutes', '--awake']];
      const any = keys.some((k) => sleep.get(k));
      if (!any) return { empty: '이 기간엔 수면 기록이 없어요.' };
      const hours = (k, col) => { const v = num(sleep.get(k)?.[col]); return v == null ? null : v / 60; };
      const datasets = stages.map(([label, col, color]) => barDataset(label, bucketValues(bk, (k) => hours(k, col)), cssVar(color), { stacked: true }));
      // 단계 데이터가 없는 날은 총 수면시간을 회색으로
      const noStage = bucketValues(bk, (k) => {
        const r = sleep.get(k); if (!r) return null;
        const staged = ['deep_minutes', 'light_minutes', 'rem_minutes'].some((c) => num(r[c]));
        return staged ? null : (num(r.sleep_duration_minutes) || 0) / 60;
      });
      if (noStage.some((v) => v)) datasets.push(barDataset('단계 없음', noStage, cssVar('--text-secondary'), { stacked: true }));
      const o = baseOptions({
        stacked: true, yTitle: '시간',
        tooltipExtra: {
          label: (c) => (c.parsed.y ? ` ${c.dataset.label} ${fmtDur(c.parsed.y * 60)}` : null),
          footer: (items) => `합계 ${fmtDur(items.reduce((a, c) => a + (c.parsed.y || 0), 0) * 60)}`,
        },
      });
      return {
        sub: bk.weekly ? '주간 평균(시간)' : '하루 수면 단계(시간)',
        legend: legend(datasets.map((d) => [d.label, d.backgroundColor])),
        chart: { data: { labels: bk.list.map((b) => b.label), datasets }, options: o },
        table: {
          headers: ['날짜', '총 수면', '깊은', '얕은', '렘', '깸', '취침→기상'],
          rows: keys.filter((k) => sleep.get(k)).reverse().map((k) => {
            const r = sleep.get(k);
            return [k, fmtDur(num(r.sleep_duration_minutes)), fmtDur(num(r.deep_minutes)), fmtDur(num(r.light_minutes)), fmtDur(num(r.rem_minutes)), fmtDur(num(r.awake_minutes)), `${hm(r.sleep_start)}→${hm(r.sleep_end)}`];
          }),
        },
      };
    },
  }));

  // 활동
  cards.push(chartCard({
    title: '활동',
    segs: [{ key: 'steps', label: '걸음' }, { key: 'kcal', label: '소비 칼로리' }, { key: 'rhr', label: '안정시 심박' }],
    build(seg) {
      const bk = buckets(keys);
      const conf = {
        steps: { get: (k) => num(snaps.get(k)?.total_steps) || null, unit: '보', fmt: fmtInt, line: false },
        kcal: { get: (k) => num(snaps.get(k)?.total_calories_kcal) || null, unit: 'kcal', fmt: fmtInt, line: false },
        rhr: { get: (k) => num(sleep.get(k)?.resting_heart_rate ?? snaps.get(k)?.resting_heart_rate) || null, unit: 'bpm', fmt: fmt1, line: true },
      }[seg];
      const vals = bucketValues(bk, conf.get);
      if (!vals.some((v) => v != null)) return { empty: '이 기간엔 기록이 없어요.' };
      const o = baseOptions({ tooltipExtra: { label: (c) => ` ${conf.fmt(c.parsed.y)} ${conf.unit}` } });
      if (conf.line) { const f = vals.filter((v) => v != null); o.scales.y.min = Math.floor(Math.min(...f) - 3); o.scales.y.max = Math.ceil(Math.max(...f) + 3); }
      const ds = conf.line ? lineDataset(conf.unit, vals, cssVar('--series-1'), vals.length) : barDataset(conf.unit, vals, cssVar('--series-1'));
      return {
        sub: `${bk.weekly ? '주간 평균' : '하루'} · 단위 ${conf.unit}`,
        chart: { data: { labels: bk.list.map((b) => b.label), datasets: [ds] }, options: o },
        table: { headers: ['날짜', conf.unit], rows: keys.filter((k) => conf.get(k) != null).reverse().map((k) => [k, conf.fmt(conf.get(k))]) },
      };
    },
  }));

  // 운동
  const sessions = strengthBySession();
  cards.push(chartCard({
    title: '운동',
    segs: [{ key: 'time', label: '운동 시간' }, { key: 'volume', label: '웨이트 볼륨' }, { key: 'sets', label: '세트 수' }],
    build(seg) {
      const bk = buckets(keys, keys.length > 45);
      if (seg === 'time') {
        // 종류별 합계 상위 3개 + 기타
        const totals = new Map();
        for (const k of keys) for (const e of workoutsOf(snaps.get(k))) totals.set(e.label || e.activity_type, (totals.get(e.label || e.activity_type) || 0) + (num(e.duration_minutes) || 0));
        if (!totals.size) return { empty: '이 기간엔 운동 기록이 없어요.' };
        const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l]) => l);
        const groups = [...top, ...(totals.size > top.length ? ['기타'] : [])];
        const colors = ['--series-1', '--series-2', '--deep'];
        const minutesOf = (k, g) => {
          let s = 0;
          for (const e of workoutsOf(snaps.get(k))) {
            const l = e.label || e.activity_type;
            if (l === g || (g === '기타' && !top.includes(l))) s += num(e.duration_minutes) || 0;
          }
          return s || null;
        };
        const datasets = groups.map((g, i) => barDataset(g, bucketValues(bk, (k) => minutesOf(k, g), 'sum'), g === '기타' ? cssVar('--text-secondary') : cssVar(colors[i]), { stacked: true }));
        const o = baseOptions({ stacked: true, yTitle: '분', tooltipExtra: { label: (c) => (c.parsed.y ? ` ${c.dataset.label} ${fmtDur(c.parsed.y)}` : null), footer: (it) => `합계 ${fmtDur(it.reduce((a, c) => a + (c.parsed.y || 0), 0))}` } });
        return {
          sub: `${bk.weekly ? '주간 합계' : '하루'} 운동 시간(분) · 종류별 · 걷기 제외(활동으로 분류)`,
          legend: legend(datasets.map((d) => [d.label, d.backgroundColor])),
          chart: { data: { labels: bk.list.map((b) => b.label), datasets }, options: o },
          table: { headers: ['날짜', '운동', '시간', '칼로리'], rows: keys.slice().reverse().flatMap((k) => workoutsOf(snaps.get(k)).map((e) => [k, e.label || e.activity_type, fmtDur(num(e.duration_minutes)), e.calories_kcal == null ? '–' : `${fmtInt(num(e.calories_kcal))}kcal`])) },
        };
      }
      const perDay = new Map();
      for (const s of sessions.values()) {
        const work = s.sets.filter(isWork);
        const cur = perDay.get(s.date) || { volume: 0, sets: 0 };
        cur.volume += work.reduce((a, x) => a + setVolume(x), 0);
        cur.sets += work.length;
        perDay.set(s.date, cur);
      }
      const get = (k) => perDay.get(k)?.[seg] || null;
      const vals = bucketValues(bk, get, 'sum');
      if (!vals.some((v) => v)) return { empty: '이 기간엔 웨이트 기록이 없어요.' };
      const unit = seg === 'volume' ? 'kg' : '세트';
      const o = baseOptions({ tooltipExtra: { label: (c) => ` ${fmtInt(c.parsed.y)} ${unit}` } });
      return {
        sub: seg === 'volume' ? `${bk.weekly ? '주간' : '하루'} 총 볼륨(중량×횟수, 워밍업 제외)` : `${bk.weekly ? '주간' : '하루'} 본 세트 수(워밍업 제외)`,
        chart: { data: { labels: bk.list.map((b) => b.label), datasets: [barDataset(unit, vals, cssVar('--series-1'))] }, options: o },
        table: { headers: ['날짜', unit], rows: keys.filter(get).reverse().map((k) => [k, fmtInt(get(k))]) },
      };
    },
  }));

  // 종목별 기록
  const exerciseCounts = new Map();
  for (const s of data.exercise_sets) if (inRange(s.date) && isWork(s) && num(s.weight_kg)) exerciseCounts.set(s.exercise_name, (exerciseCounts.get(s.exercise_name) || 0) + 1);
  const exerciseNames = [...exerciseCounts.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
  if (!exerciseNames.includes(selectedExercise)) selectedExercise = exerciseNames[0] || null;
  const exCard = chartCard({
    title: '종목별 기록',
    segs: [{ key: 'max', label: '최고 중량' }, { key: 'e1rm', label: '추정 1RM' }],
    build(seg) {
      if (!selectedExercise) return { empty: '이 기간엔 중량 기록이 있는 종목이 없어요.' };
      const best = new Map(); // date → {w, r, e1rm}
      for (const s of data.exercise_sets) {
        if (s.exercise_name !== selectedExercise || !inRange(s.date) || !isWork(s)) continue;
        const w = num(s.weight_kg), r = num(s.reps);
        if (!w) continue;
        const e = w * (1 + r / 30);
        const cur = best.get(s.date);
        const score = seg === 'max' ? w : e;
        if (!cur || score > cur.score || (score === cur.score && r > cur.r)) best.set(s.date, { w, r, e, score });
      }
      const dates = [...best.keys()].sort();
      const vals = dates.map((d) => best.get(d).score);
      const o = baseOptions({
        tooltipExtra: {
          label: (c) => { const b = best.get(dates[c.dataIndex]); return seg === 'max' ? ` ${fmt1(b.w)}kg × ${b.r}회` : ` 추정 ${fmt1(b.e)}kg (${fmt1(b.w)}kg × ${b.r}회)`; },
        },
      });
      const lo = Math.min(...vals), hi = Math.max(...vals);
      o.scales.y.min = Math.max(0, Math.floor(lo - Math.max(2, (hi - lo) * 0.2))); o.scales.y.max = Math.ceil(hi + Math.max(2, (hi - lo) * 0.2));
      return {
        sub: seg === 'max' ? '날짜별 본 세트 최고 중량(kg)' : '날짜별 추정 1RM(kg) — 중량×(1+횟수/30)',
        chart: { data: { labels: dates.map(shortLabel), datasets: [lineDataset('kg', vals, cssVar('--series-1'), dates.length)] }, options: o },
        table: { headers: ['날짜', '중량', '횟수', '추정 1RM'], rows: dates.slice().reverse().map((d) => { const b = best.get(d); return [d, `${fmt1(b.w)}kg`, b.r, `${fmt1(b.e)}kg`]; }) },
      };
    },
  });
  if (exerciseNames.length) {
    const select = h('select', { 'aria-label': '종목 선택', onchange: (e) => { selectedExercise = e.target.value; exCard._draw(); } },
      exerciseNames.map((n) => h('option', { value: n, selected: n === selectedExercise, text: `${n} (${exerciseCounts.get(n)}세트)` })));
    exCard.querySelector('.card-head h2').after(select);
  }
  cards.push(exCard);

  // 식단
  cards.push(chartCard({
    title: '식단',
    segs: [{ key: 'macro', label: '탄단지' }, { key: 'balance', label: '섭취 vs 소비' }],
    build(seg) {
      const days = keys.filter((k) => meals.has(k));
      if (!days.length) return { empty: '이 기간엔 피클이 식단 기록이 없어요.' };
      const tot = new Map(days.map((k) => [k, mealTotals(meals.get(k))]));
      if (seg === 'macro') {
        const ds = [
          barDataset('탄수화물', days.map((k) => tot.get(k).carbs * 4 || null), cssVar('--carbs'), { stacked: true }),
          barDataset('단백질', days.map((k) => tot.get(k).protein * 4 || null), cssVar('--protein'), { stacked: true }),
          barDataset('지방', days.map((k) => tot.get(k).fat * 9 || null), cssVar('--fat'), { stacked: true }),
        ];
        const grams = { 탄수화물: 'carbs', 단백질: 'protein', 지방: 'fat' };
        const o = baseOptions({
          stacked: true, yTitle: 'kcal',
          tooltipExtra: {
            label: (c) => (c.parsed.y ? ` ${c.dataset.label} ${fmtInt(tot.get(days[c.dataIndex])[grams[c.dataset.label]])}g · ${fmtInt(c.parsed.y)}kcal` : null),
            footer: (it) => { const t = tot.get(days[it[0].dataIndex]); return t.hasKcal ? `기록된 섭취 ${fmtInt(t.kcal)}kcal` : ''; },
          },
        });
        return {
          sub: '기록이 있는 날만 · 탄수화물·단백질 4kcal/g, 지방 9kcal/g으로 환산',
          legend: legend(ds.map((d) => [d.label, d.backgroundColor])),
          chart: { data: { labels: days.map(shortLabel), datasets: ds }, options: o },
          table: { headers: ['날짜', '섭취 kcal', '탄(g)', '단(g)', '지(g)', '끼니 수'], rows: days.slice().reverse().map((k) => { const t = tot.get(k); return [k, t.hasKcal ? fmtInt(t.kcal) : '–', fmtInt(t.carbs), fmtInt(t.protein), fmtInt(t.fat), meals.get(k).length]; }) },
        };
      }
      const intake = days.map((k) => (tot.get(k).hasKcal ? tot.get(k).kcal : null));
      const burn = days.map((k) => num(snaps.get(k)?.total_calories_kcal) || null);
      const ds = [barDataset('섭취', intake, cssVar('--series-2')), barDataset('소비', burn, cssVar('--series-1'))];
      const o = baseOptions({
        yTitle: 'kcal',
        tooltipExtra: {
          label: (c) => (c.parsed.y == null ? null : ` ${c.dataset.label} ${fmtInt(c.parsed.y)}kcal`),
          footer: (it) => { const i = it[0].dataIndex; return intake[i] != null && burn[i] != null ? `차이 ${signed(intake[i] - burn[i], 0, 'kcal')}` : ''; },
        },
      });
      return {
        sub: '기록이 있는 날만 · 소비는 하루 총 소비 칼로리(기초대사 포함)',
        legend: legend(ds.map((d) => [d.label, d.backgroundColor])),
        chart: { data: { labels: days.map(shortLabel), datasets: ds }, options: o },
        table: { headers: ['날짜', '섭취', '소비', '차이'], rows: days.slice().reverse().map((k, i, arr) => { const j = days.indexOf(k); return [k, fmtInt(intake[j]), fmtInt(burn[j]), intake[j] != null && burn[j] != null ? signed(intake[j] - burn[j], 0) : '–']; }) },
      };
    },
  }));

  $('charts').replaceChildren(...cards);
  cards.forEach((c) => c._draw());
}
let selectedExercise = null;

// ───────────────────────── 하루 보기 ─────────────────────────
let dayKey = todayKey();

const MEAL_ORDER = ['아침', '점심', '저녁', '간식', '야식', '기타'];
function mealSlot(r) {
  const t = (r.meal_type || '').toLowerCase();
  if (/아침|breakfast|조식/.test(t)) return '아침';
  if (/점심|lunch|중식/.test(t)) return '점심';
  if (/저녁|dinner|석식/.test(t)) return '저녁';
  if (/야식/.test(t)) return '야식';
  if (/간식|snack|디저트/.test(t)) return '간식';
  if (r.time) {
    const hh = Number(r.time.slice(0, 2));
    if (hh < 11) return '아침';
    if (hh < 16) return '점심';
    if (hh < 22) return '저녁';
    return '야식';
  }
  return '기타';
}

/** 섭취 시각 'HH:MM'. eaten_at(있으면, 타임스탬프) → time(섭취 시각 컬럼) → created_at(기록 시각) 순. */
function mealTime(r) {
  if (r.eaten_at) return hm(r.eaten_at);
  if (r.time) return r.time.slice(0, 5);
  if (r.created_at) return hm(r.created_at);
  return null;
}
const mealTimeKey = (r) => mealTime(r) || '99:99';

// 식단 보기 방식(시간순/끼니별) — 다시 그리거나 새로고침해도 유지.
const MEAL_VIEW_KEY = 'ht-viewer-meal-view';
let mealView = (() => { try { return localStorage.getItem(MEAL_VIEW_KEY) === 'slot' ? 'slot' : 'time'; } catch { return 'time'; } })();
function setMealView(v) {
  mealView = v;
  try { localStorage.setItem(MEAL_VIEW_KEY, v); } catch { /* 저장 불가(사파리 개인정보 모드 등)면 이번 세션만 유지 */ }
  render();
}

function mealRow(r, { showTime, showSlot }) {
  const hasMacro = ['carbs_g', 'protein_g', 'fat_g', 'sugar_g'].some((c) => num(r[c]) != null);
  const sugar = num(r.sugar_g) || 0;
  const time = mealTime(r);
  return h('div', { class: 'row meal-row' },
    showTime ? h('span', { class: 'meal-time', text: time || '–' }) : null,
    h('span', { class: 'grow' },
      h('span', { text: r.menu }),
      showSlot ? [' ', h('span', { class: 'badge', text: mealSlot(r) })] : null,
      hasMacro ? [h('br'), h('span', { class: 'macro-line', text: `탄 ${fmtInt(num(r.carbs_g))}g · 단 ${fmtInt(num(r.protein_g))}g · 지 ${fmtInt(num(r.fat_g))}g · 당 ${fmt1(sugar)}g` })] : null,
      r.note ? [h('br'), h('span', { class: 'macro-line note', text: r.note })] : null),
    h('span', { class: 'right', text: [!showTime && time ? time : null, r.kcal != null ? `${fmtInt(num(r.kcal))}kcal` : null].filter(Boolean).join(' · ') }));
}

/** [[초, bpm], ...] 중 형식이 맞는 점만(초 오름차순). 배열이 아니면 null(=아직 업로드 전). */
function hrPoints(v) {
  if (!Array.isArray(v)) return null;
  return v.filter((p) => Array.isArray(p) && Number.isFinite(num(p[0])) && num(p[1]) > 0)
    .map((p) => [num(p[0]), num(p[1])]).sort((a, b) => a[0] - b[0]);
}

/**
 * 심박 시계열 선 그래프 — x축은 [baseMs]로부터의 초(선형), 눈금·툴팁은 실제 시각 HH:MM.
 * 이웃 점 간격이 [gapSec]보다 크면(시계를 안 찬 구간 등) 선을 끊는다. 평균은 점선.
 * 차트는 DOM에 붙인 뒤 그려야 해서 [pending]에 (canvas, config)를 쌓고 chart-box를 돌려준다.
 */
function hrChart(points, baseMs, { gapSec, ariaLabel, pending, cls = 'hr-chart' }) {
  const bpms = points.map((p) => p[1]);
  const mean = avg(bpms);
  const data = [];
  points.forEach(([x, y], i) => {
    if (i && x - points[i - 1][0] > gapSec) data.push({ x: (x + points[i - 1][0]) / 2, y: null });
    data.push({ x, y });
  });
  const clock = (sec) => hm(new Date(baseMs + sec * 1000).toISOString());
  const o = baseOptions({
    tooltipExtra: {
      title: (items) => (items.length ? clock(items[0].parsed.x) : ''),
      label: (c) => (c.datasetIndex === 0 ? ` ${fmtInt(c.parsed.y)} bpm` : ` 평균 ${fmtInt(c.parsed.y)} bpm`),
    },
  });
  o.interaction = { mode: 'nearest', axis: 'x', intersect: false };
  const x0 = points[0][0];
  const x1 = points[points.length - 1][0];
  // 눈금은 실제 시각의 깔끔한 값(정각·30분 등)에 맞춘다 — 최대 6개.
  const step = [300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600].find((st) => (x1 - x0) / st <= 5) || 21600;
  const tz = new Date(baseMs).getTimezoneOffset() * 60; // 로컬 시각 기준 정렬
  const b0 = baseMs / 1000 - tz;
  o.scales.x = {
    ...o.scales.x, type: 'linear', min: x0, max: x1,
    ticks: { ...o.scales.x.ticks, autoSkip: false, callback: (v) => clock(v) },
    afterBuildTicks: (axis) => {
      const ticks = [];
      for (let t = Math.ceil((b0 + x0) / step) * step - b0; t <= x1; t += step) ticks.push({ value: t });
      axis.ticks = ticks;
    },
  };
  o.scales.y.min = Math.floor((Math.min(...bpms) - 5) / 10) * 10;
  o.scales.y.max = Math.ceil((Math.max(...bpms) + 5) / 10) * 10;
  const canvas = h('canvas', { role: 'img', 'aria-label': ariaLabel });
  pending.push([canvas, {
    type: 'line',
    data: {
      datasets: [
        { ...lineDataset('심박수', data, cssVar('--hr'), 0), pointRadius: 0, spanGaps: false, fill: false },
        { label: '평균', data: [{ x: x0, y: mean }, { x: x1, y: mean }], borderColor: cssVar('--text-secondary'), borderWidth: 1, borderDash: [4, 4], pointRadius: 0, pointHoverRadius: 0, fill: false },
      ],
    },
    options: o,
  }]);
  return h('div', { class: `chart-box ${cls}` }, canvas);
}

function hrSummary(avgBpm, maxBpm, minBpm) {
  if (avgBpm == null && maxBpm == null) return null;
  return h('div', { class: 'hr-summary' },
    avgBpm != null ? h('span', null, '평균 ', h('b', { text: fmtInt(avgBpm) }), ' bpm') : null,
    maxBpm != null ? h('span', null, '최대 ', h('b', { text: fmtInt(maxBpm) }), ' bpm') : null,
    minBpm != null ? h('span', { class: 'muted', text: `최저 ${fmtInt(minBpm)} bpm` }) : null);
}

const NOT_SYNCED = ' (앱 업데이트 후 동기화하면 표시돼요)';

/**
 * 운동 세션 하나의 '운동 중 심박수' 블록: 평균·최대·최저 요약 + 심박 그래프.
 * 데이터: daily_snapshots.exercises[].hr_samples = [[start로부터 초, bpm], ...] 30초 평균.
 */
function hrBlock(e, pending) {
  const pts = hrPoints(e.hr_samples);
  const bpms = pts ? pts.map((p) => p[1]) : [];
  const summary = bpms.length
    ? hrSummary(avg(bpms), Math.max(...bpms), Math.min(...bpms))
    : hrSummary(num(e.avg_heart_rate), num(e.max_heart_rate), num(e.min_heart_rate));
  if (bpms.length < 2) {
    return h('div', { class: 'hr-block' }, summary, h('div', { class: 'hr-empty', text: '심박수 기록이 없어요.' + (pts == null ? NOT_SYNCED : '') }));
  }
  return h('div', { class: 'hr-block' }, summary,
    hrChart(pts, new Date(e.start).getTime(), {
      gapSec: 150, pending,
      ariaLabel: `${e.label || e.activity_type} 운동 중 심박수 그래프, 평균 ${fmtInt(avg(bpms))} 최대 ${fmtInt(Math.max(...bpms))} bpm`,
    }));
}

const PACE_TYPES = new Set(['RUNNING', 'RUNNING_TREADMILL']);
const SPEED_TYPES = new Set(['RUNNING', 'RUNNING_TREADMILL', 'HIKING']);
/** m/s → 분'초"/km */
function fmtPace(mps) {
  if (!(mps > 0)) return '–';
  const t = Math.round(1000 / mps);
  return `${Math.floor(t / 60)}'${pad(t % 60)}"/km`;
}
const kmh = (mps) => `${fmt1(mps * 3.6)}km/h`;

/** 달리기·러닝머신·등산: 속도(페이스/km/h)·케이던스·고도 상승 한 줄. 표시할 게 없으면 null. */
function cardioLine(e) {
  if (!SPEED_TYPES.has(e.activity_type)) return null;
  const bits = [];
  let mean = num(e.mean_speed_mps);
  // 앱이 평균 속도를 못 준 세션은 거리÷시간으로 계산(표시만, 저장하지 않음).
  if (!(mean > 0) && num(e.distance_meters) > 0 && num(e.duration_minutes) > 0) mean = num(e.distance_meters) / (num(e.duration_minutes) * 60);
  const max = num(e.max_speed_mps);
  if (PACE_TYPES.has(e.activity_type)) {
    if (mean > 0) bits.push(`평균 페이스 ${fmtPace(mean)} (${kmh(mean)})`);
    if (max > 0) bits.push(`최고 ${fmtPace(max)} (${kmh(max)})`);
  } else {
    if (mean > 0) bits.push(`평균 ${kmh(mean)}`);
    if (max > 0) bits.push(`최고 ${kmh(max)}`);
  }
  const mc = num(e.mean_cadence);
  const xc = num(e.max_cadence);
  if (mc > 0 || xc > 0) bits.push(`케이던스 ${mc > 0 ? `평균 ${fmtInt(mc)}` : ''}${mc > 0 && xc > 0 ? '·' : ''}${xc > 0 ? `최대 ${fmtInt(xc)}` : ''} spm`);
  const gain = num(e.elevation_gain_meters);
  if (e.activity_type === 'HIKING' && gain != null) bits.push(`고도 상승 ${fmtInt(gain)}m`);
  return bits.length ? h('span', { class: 'macro-line', text: bits.join(' · ') }) : null;
}

const STAGE_INFO = { awake: ['깸', '--awake'], rem: ['렘', '--rem'], light: ['얕은', '--light'], deep: ['깊은', '--deep'] };

/** 수면 단계 타임라인(단계별 4줄, 시간 흐름 →). segments = [[sleep_start로부터 시작 초, 끝 초, 단계], ...]. */
function sleepTimeline(segs, baseMs) {
  const t0 = Math.min(...segs.map((s) => s[0]));
  const t1 = Math.max(...segs.map((s) => s[1]));
  const span = Math.max(1, t1 - t0);
  const clock = (sec) => hm(new Date(baseMs + sec * 1000).toISOString());
  const lanes = Object.entries(STAGE_INFO).map(([key, [label, color]]) =>
    h('div', { class: 'lane' },
      h('span', { class: 'lane-label', text: label }),
      h('div', { class: 'lane-track' },
        segs.filter((s) => s[2] === key).map(([a, b]) => h('i', {
          title: `${label} ${clock(a)}–${clock(b)} (${fmtDur(Math.round((b - a) / 60))})`,
          style: { left: `${((a - t0) / span) * 100}%`, width: `max(1px, ${((b - a) / span) * 100}%)`, background: cssVar(color) },
        })))));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => h('span', { style: { left: `${f * 100}%` }, text: clock(t0 + f * span) }));
  return h('div', { class: 'timeline', role: 'img', 'aria-label': `수면 단계 타임라인 ${clock(t0)}부터 ${clock(t1)}까지` },
    lanes, h('div', { class: 'lane' }, h('span', { class: 'lane-label' }), h('div', { class: 'lane-ticks' }, ticks)));
}

/** 수면 카드 하단: 단계 타임라인 + 수면 중 심박 그래프(sleep_logs.segments / hr_samples, sleep_start 기준 초). */
function sleepSeries(sl, pending) {
  const base = new Date(sl.sleep_start).getTime();
  const out = [];
  const segs = Array.isArray(sl.segments)
    ? sl.segments.filter((s) => Array.isArray(s) && Number.isFinite(num(s[0])) && num(s[1]) > num(s[0]) && STAGE_INFO[s[2]])
      .map((s) => [num(s[0]), num(s[1]), s[2]]).sort((a, b) => a[0] - b[0])
    : null;
  out.push(h('div', { class: 'sub-head', text: '수면 단계 흐름' }));
  out.push(segs?.length && sl.sleep_start
    ? sleepTimeline(segs, base)
    : h('div', { class: 'hr-empty', text: '수면 단계 기록이 없어요.' + (segs == null ? NOT_SYNCED : '') }));
  const pts = hrPoints(sl.hr_samples);
  out.push(h('div', { class: 'sub-head', text: '수면 중 심박수' }));
  if (pts && pts.length >= 2 && sl.sleep_start) {
    const bpms = pts.map((p) => p[1]);
    out.push(h('div', { class: 'hr-block' }, hrSummary(avg(bpms), Math.max(...bpms), Math.min(...bpms)),
      hrChart(pts, base, { gapSec: 600, pending, ariaLabel: `수면 중 심박수 그래프, 평균 ${fmtInt(avg(bpms))} bpm` })));
  } else {
    out.push(h('div', { class: 'hr-empty', text: '수면 중 심박수 기록이 없어요.' + (pts == null ? NOT_SYNCED : '') }));
  }
  return h('div', { class: 'series-block' }, out);
}

/** 활동 카드: 하루 전체 심박 그래프(daily_snapshots.hr_samples, 그날 00:00 KST 기준 초, 음수 = 전날 밤). */
function dayHrBlock(snap, pending) {
  const pts = hrPoints(snap.hr_samples);
  const head = h('div', { class: 'sub-head', text: '하루 심박수' });
  if (!pts || pts.length < 2) {
    return h('div', { class: 'series-block' }, head, h('div', { class: 'hr-empty', text: '하루 심박수 기록이 없어요.' + (pts == null ? NOT_SYNCED : '') }));
  }
  const bpms = pts.map((p) => p[1]);
  const base = new Date(`${snap.date}T00:00:00+09:00`).getTime();
  return h('div', { class: 'series-block' }, head,
    h('div', { class: 'hr-block' }, hrSummary(avg(bpms), Math.max(...bpms), Math.min(...bpms)),
      hrChart(pts, base, { gapSec: 1800, pending, cls: 'hr-chart day-hr', ariaLabel: `하루 심박수 그래프, 평균 ${fmtInt(avg(bpms))} 최저 ${fmtInt(Math.min(...bpms))} 최대 ${fmtInt(Math.max(...bpms))} bpm` })));
}

/** 활동 카드 하단: 걷기 세션 요약 줄(눌러서 펼치면 시간대별 목록). 걷기가 없으면 null. */
function walkSummary(walks) {
  if (!walks.length) return null;
  const sum = (col) => walks.reduce((a, e) => a + (num(e[col]) || 0), 0);
  const parts = [`걷기 세션 ${walks.length}회`, `총 ${fmtDur(sum('duration_minutes'))}`];
  const km = sum('distance_meters') / 1000;
  if (km) parts.push(`${fmt1(km)}km`);
  const kcal = sum('calories_kcal');
  if (kcal) parts.push(`${fmtInt(kcal)}kcal`);
  return h('details', { class: 'walks' },
    h('summary', { text: parts.join(' · ') }),
    h('div', { class: 'rows' }, walks.slice().sort((a, b) => String(a.start).localeCompare(String(b.start))).map(sessionRow)));
}

function stat(label, value, full) {
  return h('div', { class: 'stat' + (full ? ' full' : '') }, h('div', { class: 'label', text: label }), h('div', { class: 'value', text: value }));
}
function simpleCard(title, ...children) {
  return h('article', { class: 'card' }, h('div', { class: 'card-head' }, h('h2', { text: title })), ...children);
}

// ── 캘린더(월간 요약) ──
let calMonth = dayKey.slice(0, 7); // 'YYYY-MM'
let calSyncedDay = dayKey;
// 앱 기록 캘린더(record_calendar_grid.dart)와 같은 아이콘·색·분류 규칙 — Material Icons 경로(Apache 2.0).
const MARKS = [
  { key: 'strength', label: '근력운동', color: '#E0457B', paths: ['M20.57 14.86L22 13.43 20.57 12 17 15.57 8.43 7 12 3.43 10.57 2 9.14 3.43 7.71 2 5.57 4.14 4.14 2.71 2.71 4.14l1.43 1.43L2 7.71l1.43 1.43L2 10.57 3.43 12 7 8.43 15.57 17 12 20.57 13.43 22l1.43-1.43L16.29 22l2.14-2.14 1.43 1.43 1.43-1.43-1.43-1.43L22 16.29z'] },
  { key: 'hiking', label: '등산', color: '#4CAF50', paths: ['M14 6l-3.75 5 2.85 3.8-1.6 1.2C9.81 13.75 7 10 7 10l-6 8h22L14 6z'] },
  { key: 'running', label: '달리기', color: '#42A5F5', paths: ['M13.49 5.48c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm-3.6 13.9l1-4.4 2.1 2v6h2v-7.5l-2.1-2 .6-3c1.3 1.5 3.3 2.5 5.5 2.5v-2c-1.9 0-3.5-1-4.3-2.4l-1-1.6c-.4-.6-1-1-1.7-1-.3 0-.5.1-.8.1l-5.2 2.2v4.7h2v-3.4l1.8-.7-1.6 8.1-4.9-1-.4 2 7 1.4z'] },
  { key: 'swimming', label: '수영', color: '#26C6DA', paths: ['M22 21c-1.11 0-1.73-.37-2.18-.64-.37-.22-.6-.36-1.15-.36-.56 0-.78.13-1.15.36-.46.27-1.07.64-2.18.64s-1.73-.37-2.18-.64c-.37-.22-.6-.36-1.15-.36-.56 0-.78.13-1.15.36-.46.27-1.08.64-2.19.64-1.11 0-1.73-.37-2.18-.64-.37-.23-.6-.36-1.15-.36s-.78.13-1.15.36c-.46.27-1.08.64-2.19.64v-2c.56 0 .78-.13 1.15-.36.46-.27 1.08-.64 2.19-.64s1.73.37 2.18.64c.37.23.59.36 1.15.36.56 0 .78-.13 1.15-.36.46-.27 1.08-.64 2.19-.64 1.11 0 1.73.37 2.18.64.37.22.6.36 1.15.36s.78-.13 1.15-.36c.45-.27 1.07-.64 2.18-.64s1.73.37 2.18.64c.37.23.59.36 1.15.36v2zm0-4.5c-1.11 0-1.73-.37-2.18-.64-.37-.22-.6-.36-1.15-.36-.56 0-.78.13-1.15.36-.45.27-1.07.64-2.18.64s-1.73-.37-2.18-.64c-.37-.22-.6-.36-1.15-.36-.56 0-.78.13-1.15.36-.45.27-1.07.64-2.18.64s-1.73-.37-2.18-.64c-.37-.22-.6-.36-1.15-.36s-.78.13-1.15.36c-.47.27-1.09.64-2.2.64v-2c.56 0 .78-.13 1.15-.36.45-.27 1.07-.64 2.18-.64s1.73.37 2.18.64c.37.22.6.36 1.15.36.56 0 .78-.13 1.15-.36.45-.27 1.07-.64 2.18-.64s1.73.37 2.18.64c.37.22.6.36 1.15.36s.78-.13 1.15-.36c.45-.27 1.07-.64 2.18-.64s1.73.37 2.18.64c.37.22.6.36 1.15.36v2zM8.67 12c.56 0 .78-.13 1.15-.36.46-.27 1.08-.64 2.19-.64 1.11 0 1.73.37 2.18.64.37.22.6.36 1.15.36s.78-.13 1.15-.36c.12-.07.26-.15.41-.23L10.48 5C8.93 3.45 7.5 2.99 5 3v2.5c1.82-.01 2.89.39 4 1.5l1 1-3.25 3.25c.31.12.56.27.77.39.37.23.59.36 1.15.36z', 'M14 8a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0 -5 0z'] },
  { key: 'sleep', label: '수면', color: '#8B7CF6', paths: ['M12.34 2.02C6.59 1.82 2 6.42 2 12c0 5.52 4.48 10 10 10 3.71 0 6.93-2.02 8.66-5.02-7.51-.25-12.09-8.43-8.32-14.96z'] },
  { key: 'meal', label: '식단', color: '#F2A93B', paths: ['M11 9H9V2H7v7H5V2H3v7c0 2.12 1.66 3.84 3.75 3.97V22h2.5v-9.03C11.34 12.84 13 11.12 13 9V2h-2v7zm5-3v8h2.5v8H21V2c-2.76 0-5 2.24-5 4z'] },
  { key: 'note', label: '컨디션', color: '#00B894', paths: ['M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm3.5-9c.83 0 1.5-.67 1.5-1.5S16.33 8 15.5 8 14 8.67 14 9.5s.67 1.5 1.5 1.5zm-7 0c.83 0 1.5-.67 1.5-1.5S9.33 8 8.5 8 7 8.67 7 9.5 7.67 11 8.5 11zm3.5 6.5c2.33 0 4.31-1.46 5.11-3.5H6.89c.8 2.04 2.78 3.5 5.11 3.5z'] },
];

function svgIcon(mark, size) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', mark.color);
  svg.setAttribute('aria-hidden', 'true');
  for (const d of mark.paths) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

/** 앱과 같은 분류: 근력운동(OTHER/STRENGTH_TRAINING 또는 웨이트 기록), 등산, 달리기, 수영. 걷기 등은 제외. */
function exerciseCategory(type) {
  if (type === 'OTHER' || type === 'STRENGTH_TRAINING') return 'strength';
  if (type === 'HIKING') return 'hiking';
  if (type === 'RUNNING' || type === 'RUNNING_TREADMILL') return 'running';
  if (type === 'SWIMMING_POOL') return 'swimming';
  return null;
}

function dayMarks() {
  const sets = new Map();
  const add = (k, key) => { if (!sets.has(k)) sets.set(k, new Set()); sets.get(k).add(key); };
  for (const s of data.exercise_sessions) add(s.date, 'strength');
  for (const r of data.daily_snapshots) for (const e of r.exercises || []) { const c = exerciseCategory(e.activity_type); if (c) add(r.date, c); }
  for (const r of data.sleep_logs) if (num(r.sleep_duration_minutes)) add(r.date, 'sleep');
  for (const r of data.meals) add(r.date, 'meal');
  for (const r of data.daily_notes) add(r.date, 'note');
  return (k) => MARKS.filter((m) => sets.get(k)?.has(m.key));
}

function renderCalendar() {
  const [y, m] = calMonth.split('-').map(Number);
  $('cal-title').textContent = `${y}년 ${m}월`;
  const today = todayKey();
  $('cal-next').disabled = calMonth >= today.slice(0, 7);
  const marks = dayMarks();
  const first = new Date(y, m - 1, 1);
  const daysInMonth = new Date(y, m, 0).getDate();
  const cells = [];
  for (let i = 0; i < first.getDay(); i++) cells.push(h('span', { class: 'cal-day blank' }));
  for (let d = 1; d <= daysInMonth; d++) {
    const k = `${calMonth}-${pad(d)}`;
    const dow = (first.getDay() + d - 1) % 7;
    const mk = marks(k);
    const labels = mk.map((m) => m.label);
    cells.push(h('button', {
      class: ['cal-day', dow === 0 && 'sun', dow === 6 && 'sat', k === today && 'today', k === dayKey && 'selected'].filter(Boolean).join(' '),
      disabled: k > today,
      'aria-pressed': String(k === dayKey),
      'aria-label': `${m}월 ${d}일${labels.length ? ` — ${labels.join(', ')} 기록` : ''}`,
      title: labels.join(' · ') || null,
      onclick: () => { dayKey = k; render(); if (window.innerWidth < 900) $('day-title').scrollIntoView({ behavior: 'smooth', block: 'start' }); },
    },
    h('span', { class: 'n', text: d }),
    h('span', { class: 'cal-icons' }, mk.map((m) => svgIcon(m, 12)))));
  }
  $('cal-days').replaceChildren(...cells);
  $('cal-legend').replaceChildren(...MARKS.map((m) => h('span', null, svgIcon(m, 15), m.label)));

  // 이번 달 요약
  const keys = [];
  for (let d = 1; d <= daysInMonth; d++) { const k = `${calMonth}-${pad(d)}`; if (k <= today) keys.push(k); }
  const workoutDays = workoutDaySet();
  const exDays = keys.filter((k) => workoutDays.has(k)).length;
  const mealDays = keys.filter((k) => marks(k).some((m) => m.key === 'meal')).length;
  const sl = byDate('sleep_logs');
  const sleepAvg = avg(keys.map((k) => num(sl.get(k)?.sleep_duration_minutes)).filter((v) => v));
  const w = data.body_composition.filter((r) => r.date.startsWith(calMonth) && num(r.weight_kg) != null);
  const wText = !w.length ? '–' : w.length > 1 ? `${fmt1(num(w[w.length - 1].weight_kg))}kg (${signed(num(w[w.length - 1].weight_kg) - num(w[0].weight_kg), 1, 'kg')})` : `${fmt1(num(w[0].weight_kg))}kg`;
  $('cal-summary').replaceChildren(
    stat('운동한 날', `${exDays}일`),
    stat('식단 기록', `${mealDays}일`),
    stat('평균 수면', sleepAvg ? fmtDur(sleepAvg) : '–'),
    stat('체중(월말·변화)', wText));
}

function renderDay() {
  // 날짜를 새로 골랐을 때만 그 달로 맞춘다(실시간 갱신으로 다시 그릴 땐 보고 있던 달 유지).
  if (dayKey !== calSyncedDay) { calMonth = dayKey.slice(0, 7); calSyncedDay = dayKey; }
  renderCalendar();
  $('day-title').textContent = `${dayKey.replaceAll('-', '.')} (${weekday(dayKey)})`;
  $('day-next').disabled = dayKey >= todayKey();
  const k = dayKey;
  const snap = byDate('daily_snapshots').get(k);
  const sl = byDate('sleep_logs').get(k);
  const bodyRow = byDate('body_composition').get(k);
  const note = byDate('daily_notes').get(k);
  const meals = (mealsByDate().get(k) || []).slice().sort((a, b) => mealTimeKey(a).localeCompare(mealTimeKey(b)));
  const cards = [];
  const pendingCharts = []; // DOM에 붙인 뒤 그릴 차트들

  // 컨디션
  if (note) {
    cards.push(simpleCard('컨디션',
      h('div', { class: 'rows' },
        [['컨디션', note.condition], ['기분', note.mood], ['식욕', note.appetite]].filter(([, v]) => v).map(([l, v]) =>
          h('div', { class: 'row' }, h('span', { class: 'right', text: l }), h('span', { class: 'grow', text: v }))),
        note.note ? h('div', { class: 'row' }, h('span', { class: 'right', text: '메모' }), h('span', { class: 'grow note', text: note.note })) : null)));
  } else {
    cards.push(simpleCard('컨디션', h('div', { class: 'empty', text: '컨디션 기록이 없어요.' })));
  }

  // 수면
  if (sl) {
    const st = [['깊은', num(sl.deep_minutes), '--deep'], ['얕은', num(sl.light_minutes), '--light'], ['렘', num(sl.rem_minutes), '--rem'], ['깸', num(sl.awake_minutes), '--awake']];
    const total = st.reduce((a, [, v]) => a + (v || 0), 0);
    const asleep = st.slice(0, 3).reduce((a, [, v]) => a + (v || 0), 0);
    cards.push(simpleCard('수면',
      h('div', { class: 'stats' },
        stat(asleep ? '실제 수면' : '총 수면', fmtDur(asleep || num(sl.sleep_duration_minutes))),
        stat('취침 → 기상', `${hm(sl.sleep_start)} → ${hm(sl.sleep_end)}`),
        stat('수면 중 심박', sl.sleep_min_heart_rate != null ? `${fmtInt(num(sl.sleep_min_heart_rate))}~${fmtInt(num(sl.sleep_max_heart_rate))} bpm` : '–'),
        stat('안정시 심박', sl.resting_heart_rate != null ? `${fmt1(num(sl.resting_heart_rate))} bpm` : '–')),
      total ? h('div', { class: 'stagebar', role: 'img', 'aria-label': '수면 단계 비율' },
        st.filter(([, v]) => v).map(([l, v, c]) => h('div', { title: `${l} ${fmtDur(v)}`, style: { width: `${(v / total) * 100}%`, background: cssVar(c) } }))) : null,
      total ? h('div', { class: 'legend' }, st.map(([l, v, c]) => h('span', null, h('i', { style: { background: cssVar(c) } }), `${l} ${fmtDur(v)} (${Math.round(((v || 0) / total) * 100)}%)`))) : null,
      sleepSeries(sl, pendingCharts)));
  } else {
    cards.push(simpleCard('수면', h('div', { class: 'empty', text: '수면 기록이 없어요.' })));
  }

  // 활동
  if (snap) {
    cards.push(simpleCard('활동',
      h('div', { class: 'stats' },
        stat('걸음', `${fmtInt(num(snap.total_steps))}보`),
        stat('거리', snap.total_distance_meters != null ? `${fmt1(num(snap.total_distance_meters) / 1000)}km` : '–'),
        stat('활동 칼로리', snap.active_calories_kcal != null ? `${fmtInt(num(snap.active_calories_kcal))}kcal` : '–'),
        stat('총 소비 칼로리', snap.total_calories_kcal != null ? `${fmtInt(num(snap.total_calories_kcal))}kcal` : '–'),
        stat('심박 범위', snap.min_heart_rate != null ? `${fmtInt(num(snap.min_heart_rate))}~${fmtInt(num(snap.max_heart_rate))} bpm` : '–'),
        stat('산소포화도', snap.blood_oxygen_percentage != null ? `${fmt1(num(snap.blood_oxygen_percentage))}%` : '–')),
      dayHrBlock(snap, pendingCharts),
      walkSummary(walksOf(snap))));
  }

  // 체성분
  if (bodyRow) {
    cards.push(simpleCard('체성분',
      h('div', { class: 'stats' },
        stat('체중', bodyRow.weight_kg != null ? `${fmt1(num(bodyRow.weight_kg))}kg` : '–'),
        stat('체지방률', bodyRow.body_fat_percentage != null ? `${fmt1(num(bodyRow.body_fat_percentage))}%` : '–'),
        stat('골격근량', bodyRow.skeletal_muscle_mass_kg != null ? `${fmt1(num(bodyRow.skeletal_muscle_mass_kg))}kg` : '–'),
        stat('기초대사량', bodyRow.basal_metabolic_rate_kcal != null ? `${fmtInt(num(bodyRow.basal_metabolic_rate_kcal))}kcal` : '–'))));
  }

  // 운동
  // 걷기는 활동 카드로 — 운동 카드엔 의도한 운동(근력·달리기·등산·수영·기타)만.
  const exercises = workoutsOf(snap);
  const setsBySession = strengthBySession();
  const daySessions = data.exercise_sessions.filter((s) => s.date === k && setsBySession.get(s.hc_start)?.sets.length);
  if (exercises.length || daySessions.length) {
    const blocks = [];
    for (const e of exercises) blocks.push(sessionRow(e), hrBlock(e, pendingCharts));
    for (const s of daySessions) {
      const sets = (setsBySession.get(s.hc_start)?.sets || []).slice().sort((a, b) => a.exercise_order - b.exercise_order || a.set_order - b.set_order);
      if (!sets.length) continue;
      const work = sets.filter(isWork);
      blocks.push(h('div', { class: 'group-title' }, `웨이트 기록 ${hm(s.hc_start)}–${hm(s.hc_end)}`,
        h('span', { class: 'muted', text: `본 세트 ${work.length}개 · 볼륨 ${fmtInt(work.reduce((a, x) => a + setVolume(x), 0))}kg` })));
      const byEx = new Map();
      for (const x of sets) { if (!byEx.has(x.exercise_name)) byEx.set(x.exercise_name, []); byEx.get(x.exercise_name).push(x); }
      blocks.push(h('div', { class: 'rows' }, [...byEx.entries()].map(([name, xs]) => h('div', { class: 'row' },
        h('span', { class: 'grow' }, h('b', { text: name }), h('br'),
          h('span', { class: 'macro-line', text: xs.map((x) => `${x.is_warmup ? 'W ' : ''}${x.weight_kg != null ? `${fmt1(num(x.weight_kg))}kg×` : ''}${x.reps}`).join('  ·  ') })),
        h('span', { class: 'right', text: `${xs.filter(isWork).length}세트` })))));
    }
    const card = simpleCard('운동', h('div', { class: 'rows' }, blocks));
    card.classList.add('wide');
    cards.push(card);
  } else {
    cards.push(simpleCard('운동', h('div', { class: 'empty', text: '운동 기록이 없어요.' })));
  }

  // 식단
  if (meals.length) {
    const t = mealTotals(meals);
    const burn = num(snap?.total_calories_kcal);
    const macroK = [['탄', t.carbs * 4, '--carbs', t.carbs], ['단', t.protein * 4, '--protein', t.protein], ['지', t.fat * 9, '--fat', t.fat]];
    const mk = macroK.reduce((a, [, v]) => a + v, 0);
    const groups = new Map();
    for (const r of meals) { const s = mealSlot(r); if (!groups.has(s)) groups.set(s, []); groups.get(s).push(r); }
    const card = simpleCard('식단',
      h('div', { class: 'stats' },
        stat('섭취', t.hasKcal ? `${fmtInt(t.kcal)}kcal` : '–'),
        stat(burn ? '섭취 − 소비' : '끼니', burn && t.hasKcal ? `${signed(t.kcal - burn, 0, 'kcal')}` : `${meals.length}개 항목`),
        t.hasMacro ? stat('탄 · 단 · 지', `${fmtInt(t.carbs)} · ${fmtInt(t.protein)} · ${fmtInt(t.fat)}g`) : null,
        stat('당류', `${fmt1(t.sugar)}g`)),
      mk ? h('div', { class: 'stagebar', role: 'img', 'aria-label': '탄단지 칼로리 비율' }, macroK.filter(([, v]) => v).map(([l, v, c]) => h('div', { title: `${l} ${fmtInt(v)}kcal`, style: { width: `${(v / mk) * 100}%`, background: cssVar(c) } }))) : null,
      mk ? h('div', { class: 'legend' }, macroK.map(([l, v, c]) => h('span', null, h('i', { style: { background: cssVar(c) } }), `${{ 탄: '탄수화물', 단: '단백질', 지: '지방' }[l]} ${Math.round((v / mk) * 100)}%`))) : null,
      mealView === 'time'
        // 시간순: 하루 흐름대로 한 줄씩(끼니 구분은 배지로)
        ? h('div', { class: 'rows meal-timeline' }, meals.map((r) => mealRow(r, { showTime: true, showSlot: true })))
        // 끼니별: 아침/점심/저녁/간식 묶음
        : MEAL_ORDER.filter((s) => groups.has(s)).map((s) => {
          const list = groups.get(s);
          const gt = mealTotals(list);
          return [
            h('div', { class: 'group-title' }, s, h('span', { class: 'muted', text: gt.hasKcal ? `${fmtInt(gt.kcal)}kcal · 당 ${fmt1(gt.sugar)}g` : '' })),
            h('div', { class: 'rows' }, list.map((r) => mealRow(r, { showTime: false, showSlot: false }))),
          ];
        }));
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': '식단 보기 방식' },
      [['time', '시간순'], ['slot', '끼니별']].map(([v, label]) => h('button', {
        class: mealView === v ? 'active' : '', 'aria-pressed': String(mealView === v), text: label,
        onclick: () => { if (mealView !== v) setMealView(v); },
      })));
    card.querySelector('.card-head').append(h('div', { class: 'spacer' }), seg);
    card.classList.add('wide');
    cards.push(card);
  } else {
    cards.push(simpleCard('식단', h('div', { class: 'empty', text: '식단 기록이 없어요.' })));
  }

  $('day-content').replaceChildren(...cards);
  for (const [canvas, config] of pendingCharts) charts.push(new Chart(canvas, config));
}

// ───────────────────────── 화면 전환 ─────────────────────────
let currentTab = 'trends';
function render() {
  destroyCharts();
  if (currentTab === 'trends') renderTrends(); else renderDay();
}

function bindUi() {
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
    currentTab = b.dataset.tab;
    document.querySelectorAll('.tabs button').forEach((x) => x.setAttribute('aria-selected', String(x === b)));
    $('tab-trends').hidden = currentTab !== 'trends';
    $('tab-day').hidden = currentTab !== 'day';
    render();
  }));
  document.querySelectorAll('.filters button').forEach((b) => b.addEventListener('click', () => {
    rangeDays = Number(b.dataset.range);
    document.querySelectorAll('.filters button').forEach((x) => x.classList.toggle('active', x === b));
    render();
  }));
  $('day-prev').addEventListener('click', () => { dayKey = addDays(dayKey, -1); render(); });
  $('day-next').addEventListener('click', () => { if (dayKey < todayKey()) { dayKey = addDays(dayKey, 1); render(); } });
  $('day-today').addEventListener('click', () => { dayKey = todayKey(); render(); });
  // 달만 넘겨 보기(선택한 날짜는 그대로) — 다른 달 날짜를 누르면 그 날로 이동
  const shiftMonth = (n) => {
    const [y, m] = calMonth.split('-').map(Number);
    const d = new Date(y, m - 1 + n, 1);
    calMonth = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
    renderCalendar();
  };
  $('cal-prev').addEventListener('click', () => shiftMonth(-1));
  $('cal-next').addEventListener('click', () => shiftMonth(1));
  $('logout').addEventListener('click', async () => { await sb.auth.signOut(); });
  // 다크/라이트 전환 시 차트 색 다시 계산
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => render());
}

// ───────────────────────── 로그인 ─────────────────────────
function showLogin(message) {
  $('app-view').hidden = true;
  $('login-view').hidden = false;
  $('login-error').hidden = !message;
  $('login-error').textContent = message || '';
}

let started = false;
async function startApp() {
  $('login-view').hidden = true;
  $('app-view').hidden = false;
  if (started) return;
  started = true;
  setStatus('불러오는 중…');
  try {
    await loadTables();
    render();
    subscribeRealtime();
  } catch (e) {
    setStatus(`불러오기 실패: ${e.message}`);
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('login-submit');
  btn.disabled = true;
  btn.textContent = '로그인 중…';
  const { error } = await sb.auth.signInWithPassword({
    email: $('login-email').value.trim(),
    password: $('login-password').value,
  });
  btn.disabled = false;
  btn.textContent = '로그인';
  if (error) showLogin('로그인 실패 — 이메일/비밀번호를 확인해 주세요.');
  else { $('login-password').value = ''; startApp(); }
});

sb.auth.onAuthStateChange((event) => {
  if (event === 'SIGNED_OUT') {
    started = false;
    if (channel) { sb.removeChannel(channel); channel = null; }
    destroyCharts();
    Object.keys(data).forEach((t) => { data[t] = []; });
    $('charts').replaceChildren(); $('kpis').replaceChildren(); $('day-content').replaceChildren();
    showLogin();
  }
});

bindUi();
sb.auth.getSession().then(({ data: { session } }) => (session ? startApp() : showLogin()));
