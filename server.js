const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Postgres 연결 (Render 환경변수 DATABASE_URL, Neon 접속 주소) ----------
const RAW_URL = (process.env.DATABASE_URL || '').trim();
if (!RAW_URL) {
  console.error('❌ DATABASE_URL 환경변수가 없습니다. Render 서비스 설정 > Environment 에 Neon 접속 주소를 넣어 주세요.');
}
// 외부 DB(Neon 등)는 SSL 필요. 접속 주소에 붙은 sslmode·channel_binding 옵션은 떼고 SSL은 아래에서 직접 설정한다
const needSsl = /neon\.tech|\.render\.com|supabase\.co|sslmode=/.test(RAW_URL);
let DATABASE_URL = RAW_URL;
try {
  const u = new URL(RAW_URL);
  u.searchParams.delete('sslmode');
  u.searchParams.delete('channel_binding');
  DATABASE_URL = u.toString();
} catch (e) { /* 형식이 특이하면 원래 주소 사용 */ }
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: needSsl ? { rejectUnauthorized: false } : false,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 20000   // Neon이 잠들어 있다 깨어나는 시간 고려
});
pool.on('error', err => console.error('DB 연결 오류(자동 재연결):', err.message));
const q = (sql, params = []) => pool.query(sql, params);

async function initDb() {
  await q(`
    CREATE TABLE IF NOT EXISTS questions (
      id TEXT PRIMARY KEY,
      number TEXT,
      grp TEXT,
      subject TEXT,
      categorypath TEXT,
      category TEXT,
      type TEXT,
      text TEXT,
      choices TEXT,
      answer TEXT,
      explanation TEXT,
      incomplete INTEGER DEFAULT 0,
      sourcepages TEXT DEFAULT '',
      updated_by TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      meta TEXT DEFAULT ''
    )`);
  await q(`CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password TEXT NOT NULL, created_at TEXT)`);
  await q(`CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, username TEXT NOT NULL, created_at TEXT)`);
  await q(`
    CREATE TABLE IF NOT EXISTS user_stats (
      username TEXT,
      question_id TEXT,
      attempts INTEGER DEFAULT 0,
      correct INTEGER DEFAULT 0,
      wrong INTEGER DEFAULT 0,
      last TEXT,
      note TEXT DEFAULT '',
      streak INTEGER DEFAULT 0,
      PRIMARY KEY (username, question_id)
    )`);
  await q(`CREATE TABLE IF NOT EXISTS user_bookmarks (username TEXT, question_id TEXT, PRIMARY KEY (username, question_id))`);
  await q(`CREATE TABLE IF NOT EXISTS user_finalcheck (username TEXT, question_id TEXT, PRIMARY KEY (username, question_id))`);
  await q(`CREATE TABLE IF NOT EXISTS user_mastered (username TEXT, question_id TEXT, PRIMARY KEY (username, question_id))`);
  await q(`CREATE TABLE IF NOT EXISTS user_settings (username TEXT PRIMARY KEY, settings_json TEXT)`);
  // 계정별 날짜(한국시간)별 풀이 집계
  await q(`CREATE TABLE IF NOT EXISTS user_daily (username TEXT, day TEXT, attempts INTEGER DEFAULT 0, correct INTEGER DEFAULT 0, PRIMARY KEY (username, day))`);
  // 계정 생성 기록
  await q(`CREATE TABLE IF NOT EXISTS account_log (id SERIAL PRIMARY KEY, username TEXT, created_at TEXT, ip TEXT, user_agent TEXT)`);
  // 기본 문제 데이터 반영 기록
  await q(`CREATE TABLE IF NOT EXISTS seed_rows (id TEXT PRIMARY KEY, seeded_at TEXT)`);
  await q(`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)`);
  // 변시짱: 과목 구분 컬럼(기존 문제는 상법 기말), 과목별 날짜 집계
  await q(`ALTER TABLE questions ADD COLUMN IF NOT EXISTS app TEXT DEFAULT 'sangbeop2026'`);
  await q(`CREATE INDEX IF NOT EXISTS questions_app_idx ON questions (app)`);
  await q(`CREATE TABLE IF NOT EXISTS user_daily_subj (username TEXT, day TEXT, subj TEXT, attempts INTEGER DEFAULT 0, correct INTEGER DEFAULT 0, PRIMARY KEY (username, day, subj))`);
  // 실전 테스트 결과 이력(계정별)
  await q(`CREATE TABLE IF NOT EXISTS test_codes (code TEXT PRIMARY KEY, created_by TEXT, created_at TEXT, config TEXT)`);
  await q(`CREATE TABLE IF NOT EXISTS user_test_history (id SERIAL PRIMARY KEY, username TEXT, subj TEXT, created_at TEXT, summary TEXT, data TEXT)`);
  await q(`CREATE INDEX IF NOT EXISTS user_test_history_idx ON user_test_history (username, subj)`);
  console.log('Postgres 연결 및 테이블 준비 완료');
}

// ---------- 기본 문제 데이터 자동 반영 ----------
// data/sangbeop2026.json 의 문제를 서버 시작 시 DB에 반영한다.
// - 처음 보는 문제: 추가
// - 이미 반영된 문제: 사이트에서 수정하지 않았다면 새 데이터로 갱신, 수정했다면 유지, 사이트에서 삭제했다면 다시 넣지 않음
const DATA_FILE = path.join(__dirname, 'data', 'sangbeop2026.json');
// 변시짱 과목 (공법 → 민사 → 형사 순)
const SUBJECTS = [
  { key: 'const', name: '헌법', group: '공법' },
  { key: 'admin', name: '행정법', group: '공법' },
  { key: 'civil', name: '민법', group: '민사법' },
  { key: 'civpro', name: '민사소송법', group: '민사법' },
  { key: 'combar', name: '상법(푸에테)', group: '민사법' },
  { key: 'sangbeop2026', name: '상법(기말대비용)', group: '민사법' },
  { key: 'family', name: '가족법', group: '민사법' },
  { key: 'crim', name: '형법', group: '형사법' },
  { key: 'crimpro', name: '형사소송법', group: '형사법' },
  { key: 'mock2026', name: '2026 모의(6·8·10)', group: '모의고사' }
];
const SUBJ_KEYS = new Set(SUBJECTS.map(x => x.key));
const subjFile = key => key === 'sangbeop2026' ? DATA_FILE : path.join(__dirname, 'data', 'subjects', key + '.json');
const appInfos = {};
// 상법(변시) ↔ 상법(기말) 같은 지문 연결: 풀이 기록·북마크·메모를 양쪽에 함께 반영
const PARTNERS = new Map();
try {
  const lk = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'subjects', 'combar_link.json'), 'utf8'));
  for (const [a, b] of Object.entries(lk)) {
    if (!PARTNERS.has(a)) PARTNERS.set(a, []); PARTNERS.get(a).push(b);
    if (!PARTNERS.has(b)) PARTNERS.set(b, []); PARTNERS.get(b).push(a);
  }
} catch (e) { console.error('상법 연결표를 읽지 못했습니다:', e.message); }
// 2026 모의(형사법·공법) 지문 ↔ 형법·형소법·헌법·행정법에 넣은 같은 지문(또는 이미 있던 같은 지문): 기록 공유
let MOCK_LINK = {};
try {
  MOCK_LINK = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'subjects', 'mock_link.json'), 'utf8'));
  for (const [a, b] of Object.entries(MOCK_LINK)) {
    if (!PARTNERS.has(a)) PARTNERS.set(a, []); PARTNERS.get(a).push(b);
    if (!PARTNERS.has(b)) PARTNERS.set(b, []); PARTNERS.get(b).push(a);
  }
} catch (e) { console.error('모의 연결표를 읽지 못했습니다:', e.message); }
let DUP_LINK = {};
try {
  DUP_LINK = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'subjects', 'dup_link.json'), 'utf8'));
  for (const [a, b] of Object.entries(DUP_LINK)) {
    if (!PARTNERS.has(a)) PARTNERS.set(a, []); PARTNERS.get(a).push(b);
    if (!PARTNERS.has(b)) PARTNERS.set(b, []); PARTNERS.get(b).push(a);
  }
} catch (e) {}
let FOCUS_LINK = {};
try {
  FOCUS_LINK = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'subjects', 'focus_link.json'), 'utf8'));
  for (const [a, b] of Object.entries(FOCUS_LINK)) {
    if (!PARTNERS.has(a)) PARTNERS.set(a, []); PARTNERS.get(a).push(b);
    if (!PARTNERS.has(b)) PARTNERS.set(b, []); PARTNERS.get(b).push(a);
  }
} catch (e) {}
const withPartners = id => [String(id), ...(PARTNERS.get(String(id)) || [])];
const SEED_USER = 'system';
const ADMIN_NAME = '관리자';   // 이 닉네임으로 처음 만든 계정이 관리자
const QCOLS = ['id', 'number', 'grp', 'subject', 'categorypath', 'category', 'type', 'text', 'choices', 'answer', 'explanation', 'incomplete', 'sourcepages', 'updated_by', 'updated_at', 'meta', 'app'];
const UPSERT_TAIL = `ON CONFLICT (id) DO UPDATE SET ${QCOLS.filter(c => c !== 'id').map(c => `${c} = EXCLUDED.${c}`).join(', ')}`;

async function upsertQuestions(rows) {
  // rows: 배열의 배열 (QCOLS 순서)
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const params = [];
    const values = chunk.map((r, j) => {
      r.forEach(v => params.push(v));
      return '(' + r.map((_, k) => `$${j * QCOLS.length + k + 1}`).join(',') + ')';
    });
    await q(`INSERT INTO questions (${QCOLS.join(',')}) VALUES ${values.join(',')} ${UPSERT_TAIL}`, params);
    invalidateBank();
  }
}

async function seedAll() {
  for (const sj of SUBJECTS) {
    try { await seedQuestions(sj); } catch (e) { console.error(`[${sj.name}] 반영 실패:`, e.message); }
  }
  await migrateLinkedStats();
  try { await copyPairRecords(MOCK_LINK, 'link_migrated_mock26_v1'); } catch (e) { console.error('모의 연결 기록 복사 실패:', e.message); }
  try { await copyPairRecords(FOCUS_LINK, 'link_focus_1229_v2'); } catch (e) { console.error('집중세트 기록 복사 실패:', e.message); }
  try { await copyPairRecords(DUP_LINK, 'link_dup_1229_b'); } catch (e) { console.error('중복 연결 기록 복사 실패:', e.message); }
  try { await applyRowPatch('crim_patch_1229.json', 'crim_patch_1229_v1'); } catch (e) { console.error('형법 보정 실패:', e.message); }
  try { await applyRowPatch('dup_patch_1229b.json', 'dup_patch_1229b_v1'); } catch (e) { console.error('중복 숨김 실패:', e.message); }
  try { await copyPairRecords(DUP_LINK, 'link_dup_1229_c'); } catch (e) { console.error('중복 연결 기록 복사 실패:', e.message); }
  try { await applyRowPatch('dup_patch_1229c.json', 'dup_patch_1229c_v2'); } catch (e) { console.error('중복 숨김 실패:', e.message); }
  try { await applyRowPatch('dw_hide_1230.json', 'dw_hide_1230_v26'); } catch (e) { console.error('박도원 숨김 실패:', e.message); }
  try { await applyRowPatch('const_src_trs.json', 'const_src_trs_v1'); } catch (e) { console.error('헌법 출처 변경 실패:', e.message); }
  try { await applyRowPatch('choipan_exp_trim.json', 'choipan_exp_trim_v1'); } catch (e) { console.error('최판 해설 정리 실패:', e.message); }
  try { await copyPairRecords(DUP_LINK, 'link_dup_0102b'); } catch (e) { console.error('중복 연결 기록 복사 실패:', e.message); }
  try { await applyRowPatch('choipan_dup_hide_v2.json', 'choipan_dup_hide_v2'); } catch (e) { console.error('최판 중복 숨김 실패:', e.message); }
  try { await applyRowPatch('choipan_0102.json', 'choipan_jungpage_ctx_v1'); } catch (e) { console.error('최판 쪽수·앞판시 보정 실패:', e.message); }
  try { await normalizeEditedSpacing('행정법', 'norm_space_admin_v1'); } catch (e) { console.error('띄어쓰기 정리 실패:', e.message); }
  try { await applyExtraToc('extra_toc_v1'); } catch (e) { console.error('추가문제 목차 이동 실패:', e.message); }
  for (const id of ['hyunggak-934', 'fx-hyunggak-934']) {
    try {
      const flag = 'fix_934_v1:' + id;
      const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
      if (!done.rows[0]) {
        const r = await q(`SELECT text FROM questions WHERE id = $1`, [id]);
        if (r.rows[0]) {
          await q(`UPDATE questions SET text = $2, answer = 'O', explanation = $3 WHERE id = $1`,
            [id, r.rows[0].text.replace('증거인멸에 있었다면', '증거인멸에 있다 할지라도'),
             '(4287형상47) 증거인멸 목적이라도 석유로 건물에 연소되기 용이하게 점화했으면 건조물방화의 (미필적) 고의 인정 — 목적이 아니라 수단·방법으로 판단.']);
          invalidateBank();
        }
        await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
      }
    } catch (e) { console.error('934 수정 실패:', e.message); }
  }
  try { await fixQuestionText('hyungso-1273', '(1), (2) 죄 에는 1개의 형이 선고되어야 하므로 대법원은 (1), (2) 죄 전부에 대하여 파기 환송하여야 하고, 환송받은 법원은 (1) 죄 부분을 유죄로 판단하더라도 형을 선고하지 아니한다는 주문을 선고하거나, 형법 제39조 제1항에 의하여 형을 면제하여야 한다',
    '대법원은 무죄 부분인 (1) 죄만 파기 환송하여야 하고, 환송받은 법원은 (1) 죄 부분을 유죄로 판단하더라도 형을 선고하지 아니한다는 주문을 선고할 수 있다', 'O', 'fix_hyungso1273_v1'); } catch (e) { console.error('문항 수정 실패:', e.message); }
  try { await importUserRecords('data/import/lkh_merge.json', 'import_lkh_v1'); } catch (e) { console.error('학습기록 가져오기 실패:', e.message); }
  try { await wipeSubjectRecords('이광희', 'civil', 'wipe_civil_lkh_v1'); } catch (e) { console.error('기록 삭제 실패:', e.message); }
  try { await moveDay('이광희', '2026-12-07', '2026-12-06', 'move_day_lkh_1207'); } catch (e) { console.error('날짜 이동 실패:', e.message); }
  try { await importFinalChecks('data/import/lkh_final.json', 'import_final_lkh_v1'); } catch (e) { console.error('막판체크 가져오기 실패:', e.message); }
  try { await wipeLatestDayWrongs('이광희', ['2026-12-07', '2026-12-08'], 'wipe_wrong_lkh_1208'); } catch (e) { console.error('오답 기록 삭제 실패:', e.message); }
}
// 1회용: 가장 최근 학습일에 '마지막 풀이가 오답'으로 남은 문항의 그 오답 1회를 되돌림(테스트에서 안 푼 문제가 오답 처리된 것 정리)
async function wipeLatestDayWrongs(u, allowDays, flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  const mx = await q(`SELECT MAX(last) AS m FROM user_stats WHERE username = $1`, [u]);
  if (!mx.rows[0] || !mx.rows[0].m) return;
  const day = kstDay(new Date(mx.rows[0].m));
  if (!allowDays.includes(day)) { console.log(`오답 정리 건너뜀: 최근 학습일 ${day}`); return; }
  const start = new Date(Date.parse(day + 'T00:00:00Z') - 6 * 3600 * 1000).toISOString();
  const end = new Date(Date.parse(day + 'T00:00:00Z') + 18 * 3600 * 1000).toISOString();
  const rows = (await q(`SELECT question_id, attempts, wrong FROM user_stats
    WHERE username = $1 AND last >= $2 AND last < $3 AND COALESCE(streak, 0) = 0 AND wrong > 0`, [u, start, end])).rows;
  const ids = new Set(rows.map(r => r.question_id));
  const apps = new Map((await q(`SELECT id, app FROM questions WHERE id = ANY($1::text[])`, [[...ids]])).rows.map(r => [r.id, r.app]));
  const seen = new Set(), perSubj = new Map();
  let groups = 0;
  for (const r of rows) {
    if (r.attempts <= 1) await q(`DELETE FROM user_stats WHERE username = $1 AND question_id = $2`, [u, r.question_id]);
    else await q(`UPDATE user_stats SET attempts = attempts - 1, wrong = wrong - 1 WHERE username = $1 AND question_id = $2`, [u, r.question_id]);
    if (seen.has(r.question_id)) continue;   // 연결 문항(같은 문제)은 일일 집계에서 한 번만
    withPartners(r.question_id).forEach(x => seen.add(x));
    groups++;
    const a = apps.get(r.question_id);
    if (a) perSubj.set(a, (perSubj.get(a) || 0) + 1);
  }
  if (groups) {
    await q(`UPDATE user_daily SET attempts = GREATEST(0, attempts - $3) WHERE username = $1 AND day = $2`, [u, day, groups]);
    for (const [sj, n] of perSubj) await q(`UPDATE user_daily_subj SET attempts = GREATEST(0, attempts - $4) WHERE username = $1 AND day = $2 AND subj = $3`, [u, day, sj, n]);
  }
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`${u} ${day} 오답 기록 정리: 문항 ${rows.length}개(문제 ${groups}개)`);
}
// 1회용: 다른 앱 백업의 막판체크를 해당 계정에 추가
async function importFinalChecks(file, flag) {
  const fp = path.join(__dirname, file);
  if (!fs.existsSync(fp)) return;
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const ex = await q(`SELECT 1 FROM users WHERE username = $1`, [d.username]);
  if (!ex.rows[0]) return;
  await q(`INSERT INTO user_finalcheck (username, question_id) SELECT $1, x FROM unnest($2::text[]) AS x ON CONFLICT DO NOTHING`, [d.username, d.finalChecks]);
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`막판체크 가져오기 완료: ${d.username} ${d.finalChecks.length}개`);
}
// 1회용: 학습일 기준 변경(새벽 3시) 전에 다음 날로 잡힌 기록을 전날로 옮김. 실제 그날(새벽 3시 이후)이 되면 실행하지 않음
async function moveDay(u, from, to, flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  if (kstDay() >= from) { console.log('날짜 이동 건너뜀: 이미 ' + from + ' 학습일'); return; }
  await q(`INSERT INTO user_daily (username, day, attempts, correct)
    SELECT username, $3, attempts, correct FROM user_daily WHERE username = $1 AND day = $2
    ON CONFLICT (username, day) DO UPDATE SET attempts = user_daily.attempts + EXCLUDED.attempts, correct = user_daily.correct + EXCLUDED.correct`, [u, from, to]);
  await q(`DELETE FROM user_daily WHERE username = $1 AND day = $2`, [u, from]);
  await q(`INSERT INTO user_daily_subj (username, day, subj, attempts, correct)
    SELECT username, $3, subj, attempts, correct FROM user_daily_subj WHERE username = $1 AND day = $2
    ON CONFLICT (username, day, subj) DO UPDATE SET attempts = user_daily_subj.attempts + EXCLUDED.attempts, correct = user_daily_subj.correct + EXCLUDED.correct`, [u, from, to]);
  await q(`DELETE FROM user_daily_subj WHERE username = $1 AND day = $2`, [u, from]);
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`${u} 학습기록 ${from} → ${to} 이동 완료`);
}
// 1회용: 특정 계정의 한 과목 풀이기록·북마크·과목별 일일집계 삭제(문제 파일 교체로 섞인 기록 정리)
async function wipeSubjectRecords(u, subj, flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  const pat = subj === 'civil' ? '^civil[0-9]*-' : '^$';
  const inSubj = `(question_id IN (SELECT id FROM questions WHERE app = $2) OR question_id ~ $3)`;
  const a = await q(`DELETE FROM user_stats WHERE username = $1 AND ${inSubj}`, [u, subj, pat]);
  const b = await q(`DELETE FROM user_bookmarks WHERE username = $1 AND ${inSubj}`, [u, subj, pat]);
  await q(`DELETE FROM user_daily_subj WHERE username = $1 AND subj = $2`, [u, subj]);
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`${u} ${subj} 기록 삭제: 풀이 ${a.rowCount}, 북마크 ${b.rowCount}`);
}
// 1회용: 다른 앱 백업을 병합한 학습기록으로 해당 계정 기록 대체(문항별 기록은 덮어쓰기, 북마크는 교체, 날짜별 집계는 더하기)
async function importUserRecords(file, flag) {
  const fp = path.join(__dirname, file);
  if (!fs.existsSync(fp)) return;
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const u = d.username;
  const ex = await q(`SELECT 1 FROM users WHERE username = $1`, [u]);
  if (!ex.rows[0]) { console.log(`학습기록 가져오기 보류: 계정 ${u} 없음`); return; }
  const ids = Object.keys(d.stats), S = ids.map(k => d.stats[k]);
  await q(`INSERT INTO user_stats (username, question_id, attempts, correct, wrong, last, streak)
    SELECT $1, t.id, t.a, t.c, t.w, t.l, t.s FROM unnest($2::text[], $3::int[], $4::int[], $5::int[], $6::text[], $7::int[]) AS t(id, a, c, w, l, s)
    ON CONFLICT (username, question_id) DO UPDATE SET attempts = EXCLUDED.attempts, correct = EXCLUDED.correct,
      wrong = EXCLUDED.wrong, last = EXCLUDED.last, streak = EXCLUDED.streak`,
    [u, ids, S.map(x => x.attempts | 0), S.map(x => x.correct | 0), S.map(x => x.wrong | 0), S.map(x => String(x.last || '')), S.map(x => x.streak | 0)]);
  await q(`DELETE FROM user_bookmarks WHERE username = $1`, [u]);
  await q(`INSERT INTO user_bookmarks (username, question_id) SELECT $1, x FROM unnest($2::text[]) AS x ON CONFLICT DO NOTHING`, [u, d.bookmarks]);
  await q(`INSERT INTO user_daily (username, day, attempts, correct)
    SELECT $1, t.d, t.a, t.c FROM unnest($2::text[], $3::int[], $4::int[]) AS t(d, a, c)
    ON CONFLICT (username, day) DO UPDATE SET attempts = user_daily.attempts + EXCLUDED.attempts, correct = user_daily.correct + EXCLUDED.correct`,
    [u, d.daily.map(x => x.day), d.daily.map(x => x.attempts), d.daily.map(x => x.correct)]);
  await q(`INSERT INTO user_daily_subj (username, day, subj, attempts, correct)
    SELECT $1, t.d, t.s, t.a, t.c FROM unnest($2::text[], $3::text[], $4::int[], $5::int[]) AS t(d, s, a, c)
    ON CONFLICT (username, day, subj) DO UPDATE SET attempts = user_daily_subj.attempts + EXCLUDED.attempts, correct = user_daily_subj.correct + EXCLUDED.correct`,
    [u, d.dailySubj.map(x => x.day), d.dailySubj.map(x => x.subj), d.dailySubj.map(x => x.attempts), d.dailySubj.map(x => x.correct)]);
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`학습기록 가져오기 완료: ${u} 문항 ${ids.length}, 북마크 ${d.bookmarks.length}`);
}
// 1회용: 사이트에서 수정된 적이 있어 파일 반영이 안 되는 문항도 특정 문구를 고침
// 1회용: 진모·2026 모의 추가문제를 각 과목의 '추가문제 > 진모/6모/8모/10모' 목차로 옮기고 회차 태그 제거(사이트 수정본 포함)
async function applyExtraToc(flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  let map = {};
  try { map = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'subjects', 'extra_toc.json'), 'utf8')); } catch (e) { return; }
  let n = 0;
  for (const rows of Object.values(map)) {
    const ids = rows.map(r => r[0]);
    const cur = await q(`SELECT id, meta FROM questions WHERE id = ANY($1::text[])`, [ids]);
    const metas = new Map(cur.rows.map(r => [r.id, r.meta]));
    for (const [id, num, cp] of rows) {
      if (!metas.has(id)) continue;
      let m = {}; try { m = JSON.parse(metas.get(id) || '{}') || {}; } catch (e) {}
      for (const k of ['examTag', 'exam', 'examTitle', 'examType']) delete m[k];
      await q(`UPDATE questions SET number = $2, categorypath = $3, category = $4, meta = $5 WHERE id = $1`,
        [id, num, JSON.stringify(cp), cp.join(' > '), JSON.stringify(m)]);
      n++;
    }
  }
  invalidateBank();
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`추가문제 목차 이동: ${n}문제`);
}
// 1회용: 목차 이동(cp)·숨김(hide)을 사이트 수정본까지 포함해 DB에 반영

function normSpacing(s) {
  if (!s) return s;
  const P = '(?:상|이|가|은|는|을|를|의|에|와|과|로|으로|도|만|에서|에게|이나|이라|이란|에도|에는|이며|이고|등|과의|와의|으로서|로서|에의|에서의|에서는|부터|까지|조차|처럼|보다|이므로|이어서|이지만|인|일|임)';
  s = s.replace(/「\s+/g, '「').replace(/\s+」/g, '」');
  s = s.replace(/([가-힣0-9A-Za-z\)」’”,])「/g, '$1 「');
  s = s.replace(new RegExp('」(?=[가-힣0-9])(?!' + P + ')', 'g'), '」 ');
  s = s.replace(/제\s+(\d+)\s*(조|항|호|편|장|절)/g, '제$1$2').replace(/(조|항)(?=제\d)/g, '$1 ');
  s = s.replace(/([가-힣])\s?수\s?(있|없)/g, (m, a, b) => ((a.charCodeAt(0) - 0xAC00) % 28 === 8 ? a + ' 수 ' + b : m));
  s = s.replace(/[ \t]+([,)」』\]])/g, '$1').replace(/([(\[「『])[ \t]+/g, '$1');
  s = s.replace(/[ \t]*·[ \t]*/g, '·').replace(/,(?=[가-힣A-Za-z「(])/g, ', ');
  s = s.replace(/(\S)[ \t]{2,}(?=\S)/g, '$1 ').replace(/[ \t]+\n/g, '\n');
  return s;
}
async function normalizeEditedSpacing(subject, flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  const r = await q(`SELECT id, text, explanation FROM questions WHERE subject = $1 AND updated_by <> $2`, [subject, SEED_USER]);
  let n = 0;
  for (const row of r.rows) {
    const t = normSpacing(row.text), e = normSpacing(row.explanation);
    if (t !== row.text || e !== row.explanation) { await q(`UPDATE questions SET text = $2, explanation = $3 WHERE id = $1`, [row.id, t, e]); n++; }
  }
  if (n) invalidateBank();
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`띄어쓰기 정리(${subject}): ${n}문제`);
}
async function applyRowPatch(file, flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'subjects', file), 'utf8')); } catch (e) { return; }
  const cur = await q(`SELECT id, meta FROM questions WHERE id = ANY($1::text[])`, [rows.map(r => r.id)]);
  const metas = new Map(cur.rows.map(r => [r.id, r.meta]));
  let n = 0;
  for (const r of rows) {
    if (!metas.has(r.id)) continue;
    let m = {}; try { m = JSON.parse(metas.get(r.id) || '{}') || {}; } catch (e) {}
    if (r.hide) { m.hidden = true; m.userHidden = true; m.hiddenReason = 'duplicate'; }
    if (r.unhide) { delete m.hidden; delete m.userHidden; delete m.hiddenReason; }
    if (r.meta) Object.assign(m, r.meta);
    if (r.sp != null) await q(`UPDATE questions SET sourcepages = $2 WHERE id = $1`, [r.id, r.sp]);
    if (r.exp != null) await q(`UPDATE questions SET explanation = $2 WHERE id = $1 AND explanation = $3`, [r.id, r.exp, r.expOld || '']);
    if (r.text != null) await q(`UPDATE questions SET text = $2 WHERE id = $1 AND text = $3`, [r.id, r.text, r.textOld || '']);
    if (r.cp) await q(`UPDATE questions SET categorypath = $2, category = $3, meta = $4 WHERE id = $1`, [r.id, JSON.stringify(r.cp), r.cp.join(' > '), JSON.stringify(m)]);
    else await q(`UPDATE questions SET meta = $2 WHERE id = $1`, [r.id, JSON.stringify(m)]);
    n++;
  }
  invalidateBank();
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`문항 보정(${file}): ${n}문제`);
}
async function fixQuestionText(id, from, to, answer, flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  const r = await q(`SELECT text FROM questions WHERE id = $1`, [id]);
  if (r.rows[0] && r.rows[0].text.includes(from)) {
    await q(`UPDATE questions SET text = $2, answer = $3 WHERE id = $1`, [id, r.rows[0].text.replace(from, to), answer]);
    invalidateBank();
    console.log(`문항 수정: ${id}`);
  }
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
}
// 1회용: 연결한 두 지문 사이에 이미 있던 풀이 기록·메모·북마크·막판체크·완벽이해를 서로 복사(한쪽에만 있으면 다른 쪽에 채움)
async function copyPairRecords(map, flag) {
  const done = await q(`SELECT value FROM app_meta WHERE key = $1`, [flag]);
  if (done.rows[0]) return;
  const a = [], b = [];
  for (const [x, y] of Object.entries(map)) { a.push(x, y); b.push(y, x); }
  if (!a.length) return;
  const st = await q(`INSERT INTO user_stats (username, question_id, attempts, correct, wrong, last, note, streak)
    SELECT s.username, m.dst, s.attempts, s.correct, s.wrong, s.last, s.note, s.streak
    FROM user_stats s JOIN unnest($1::text[], $2::text[]) AS m(src, dst) ON s.question_id = m.src
    ON CONFLICT (username, question_id) DO NOTHING`, [a, b]);
  for (const t of ['user_bookmarks', 'user_finalcheck', 'user_mastered'])
    await q(`INSERT INTO ${t} (username, question_id)
      SELECT s.username, m.dst FROM ${t} s JOIN unnest($1::text[], $2::text[]) AS m(src, dst) ON s.question_id = m.src
      ON CONFLICT DO NOTHING`, [a, b]);
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2)`, [flag, new Date().toISOString()]);
  console.log(`연결 지문 기록 복사 완료(${flag}): 풀이 ${st.rowCount}건`);
}
// 최초 1회: 상법(기말) 풀이 기록을 연결된 상법(변시) 지문에 복사
async function migrateLinkedStats() {
  const done = await q(`SELECT value FROM app_meta WHERE key = 'link_migrated_v1'`);
  if (done.rows[0]) return;
  const a = [], b = [];
  for (const [x, arr] of PARTNERS) for (const y of arr) { a.push(x); b.push(y); }
  if (!a.length) return;
  await q(`INSERT INTO user_stats (username, question_id, attempts, correct, wrong, last, note, streak)
    SELECT s.username, m.dst, s.attempts, s.correct, s.wrong, s.last, s.note, s.streak
    FROM user_stats s JOIN unnest($1::text[], $2::text[]) AS m(src, dst) ON s.question_id = m.src
    ON CONFLICT (username, question_id) DO NOTHING`, [a, b]);
  await q(`INSERT INTO user_bookmarks (username, question_id)
    SELECT s.username, m.dst FROM user_bookmarks s JOIN unnest($1::text[], $2::text[]) AS m(src, dst) ON s.question_id = m.src
    ON CONFLICT DO NOTHING`, [a, b]);
  await q(`INSERT INTO app_meta (key, value) VALUES ('link_migrated_v1', $1)`, [new Date().toISOString()]);
  console.log('상법(기말) → 상법(변시) 연결 지문 풀이 기록 복사 완료');
}
async function seedQuestions(sj) {
  const file = subjFile(sj.key);
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return console.error('문제 데이터 파일을 읽지 못했습니다:', file, e.message); }
  appInfos[sj.key] = { key: sj.key, name: sj.name, group: sj.group, title: sj.name, exams: data.exams || [], categoryOrder: data.categoryOrder || [], version: data.version || '' };
  const vkey = sj.key === 'sangbeop2026' ? 'data_version' : 'data_version:' + sj.key;
  const cur = await q(`SELECT value FROM app_meta WHERE key = $1`, [vkey]);
  if (cur.rows[0] && cur.rows[0].value === data.version) {
    return console.log(`[${sj.name}] 최신 상태 (버전 ${data.version}, ${data.questions.length}문제)`);
  }
  const seededRows = await q(`SELECT s.id, qq.updated_by, qq.app, qq.meta FROM seed_rows s LEFT JOIN questions qq ON qq.id = s.id`);
  const seeded = new Map(seededRows.rows.map(r => [r.id, r.updated_by]));
  const rowApp = new Map(seededRows.rows.map(r => [r.id, r]));
  const now = new Date().toISOString();
  const rows = []; const ids = [];
  let added = 0, updated = 0, kept = 0;
  for (const x of data.questions) {
    if (seeded.has(x.id)) {
      const by = seeded.get(x.id);
      if (by === null || by === undefined) { kept++; continue; } // 사이트에서 삭제한 문제
      if (by !== SEED_USER) {                                     // 사이트에서 수정한 문제
        const r0 = rowApp.get(x.id);
        if (r0 && r0.app && r0.app !== sj.key) {                  // 다른 과목으로 옮긴 문제(예: 민/상 최판): 내용은 두고 과목·목차만 옮김
          let m = {}; try { m = JSON.parse(r0.meta || '{}') || {}; } catch (e) {}
          m.app = sj.key;
          await q(`UPDATE questions SET app = $2, categorypath = $3, category = $4, subject = $5, meta = $6 WHERE id = $1`,
            [x.id, sj.key, JSON.stringify(x.categoryPath), x.category, x.subject, JSON.stringify(m)]);
          invalidateBank();
        }
        kept++; continue;
      }
      updated++;
    } else added++;
    rows.push([x.id, x.number, x.group, x.subject, JSON.stringify(x.categoryPath), x.category, x.type, x.text,
      JSON.stringify(x.choices || []), x.answer, x.explanation, 0, x.sourcePages || '', SEED_USER, now, JSON.stringify(x.meta || {}), sj.key]);
    ids.push(x.id);
  }
  await upsertQuestions(rows);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    await q(`INSERT INTO seed_rows (id, seeded_at) SELECT unnest($1::text[]), $2 ON CONFLICT (id) DO UPDATE SET seeded_at = EXCLUDED.seeded_at`, [chunk, now]);
  }
  // 데이터 파일에서 삭제 목록(removed)에 올린 문제는 DB에서도 지움
  const removed = Array.isArray(data.removed) ? data.removed.filter(id => !ids.includes(id)) : [];
  if (removed.length) {
    for (const t of ['questions', 'user_stats', 'user_bookmarks', 'user_finalcheck', 'user_mastered'])
      await q(`DELETE FROM ${t} WHERE ${t === 'questions' ? 'id' : 'question_id'} = ANY($1::text[])`, [removed]);
    console.log(`[${sj.name}] 삭제 목록 반영: ${removed.length}문제`);
  }
  await q(`INSERT INTO app_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [vkey, data.version]);
  console.log(`[${sj.name}] 문제 데이터 반영 완료: 추가 ${added} / 갱신 ${updated} / 사이트 수정·삭제본 유지 ${kept}`);
}

// ---------- 도우미 ----------
// 학습일 기준: 한국시간 새벽 3시에 하루가 바뀜(KST-3h = UTC+6h)
function kstDay(d = new Date()) {
  return new Date(d.getTime() + 6 * 3600 * 1000).toISOString().slice(0, 10);
}
function sendJson(req, res, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  if (body.length > 20000 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    zlib.gzip(body, (err, gz) => {
      if (err) return res.json(obj);
      res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
      res.send(gz);
    });
  } else res.json(obj);
}
// async 라우트 오류를 500으로 응답
const wrap = fn => (req, res, next) => fn(req, res, next).catch(err => {
  console.error(err);
  res.status(500).json({ error: err.message || '서버 오류' });
});

// ---------- 비밀번호 / 세션 ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pw, stored) {
  if (!stored) return false;
  if (!stored.startsWith('scrypt$')) return pw === stored;
  const [, salt, hash] = stored.split('$');
  const test = crypto.scryptSync(pw, salt, 64);
  const orig = Buffer.from(hash, 'hex');
  return orig.length === test.length && crypto.timingSafeEqual(orig, test);
}
async function optionalAuth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (token) {
      const r = await q(`SELECT username FROM sessions WHERE token = $1`, [token]);
      if (r.rows[0]) req.user = r.rows[0].username;
    }
  } catch (e) { console.error(e.message); }
  next();
}
function requireAuth(req, res, next) {
  optionalAuth(req, res, () => {
    if (!req.user) return res.status(401).json({ error: '로그인이 필요합니다. 다시 로그인해 주세요.' });
    next();
  });
}

function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user !== ADMIN_NAME) return res.status(403).json({ error: '관리자만 사용할 수 있습니다.' });
    next();
  });
}

function rowToQuestion(r) {
  let meta = {};
  if (r.meta) { try { meta = JSON.parse(r.meta); } catch (e) {} }
  const sys = !r.updated_by || r.updated_by === SEED_USER;
  return {
    id: r.id,
    number: r.number,
    group: r.grp,
    subject: r.subject,
    categoryPath: r.categorypath ? JSON.parse(r.categorypath) : ['기본단원'],
    category: r.category,
    type: r.type,
    text: r.text,
    choices: r.choices ? JSON.parse(r.choices) : [],
    answer: r.answer,
    explanation: r.explanation,
    incomplete: Boolean(r.incomplete),
    sourcePages: r.sourcepages,
    updatedBy: sys ? '' : r.updated_by,
    updatedAt: sys ? '' : (r.updated_at || ''),
    meta
  };
}

// 1. 공용 문제 + (로그인 시) 본인 학습 데이터 로드
// 과목별 문제·문항 수 메모리 캐시(문제가 바뀌면 비움) — 과목 진입 시 DB 전체 조회를 피함
let bankCache = {}, countsCache = null, bankVer = Date.now().toString(36);
function invalidateBank() { bankCache = {}; countsCache = null; bankVer = Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
async function getCounts() {
  if (countsCache) return countsCache;
  const cr = await q(`SELECT app, COUNT(*)::int AS n FROM questions WHERE COALESCE(meta, '') NOT LIKE '%"hidden":true%' AND COALESCE(meta, '') NOT LIKE '%"dupOf"%' GROUP BY app`);
  const counts = {}; cr.rows.forEach(r => { counts[r.app || 'sangbeop2026'] = r.n; });
  return (countsCache = counts);
}
async function getBank(subj) {
  if (bankCache[subj]) return bankCache[subj];
  const ver = bankVer;
  const qr = await q(`SELECT * FROM questions WHERE app = $1 ORDER BY (CASE WHEN number ~ '^[0-9]+$' THEN number::bigint ELSE 0 END) ASC, id ASC`, [subj]);
  const rows = qr.rows.map(rowToQuestion);
  if (ver === bankVer) bankCache[subj] = rows;
  return rows;
}

app.get('/api/bootstrap', optionalAuth, wrap(async (req, res) => {
  const username = req.user;
  const subj = SUBJ_KEYS.has(String(req.query.subj || '')) ? String(req.query.subj) : null;
  const counts = await getCounts();
  const subjects = SUBJECTS.map(x => ({ ...x, count: counts[x.key] || 0 }));
  let bank = [], bankSame = false;
  const ver = bankVer;
  if (subj) {
    // 브라우저가 같은 판의 문제를 이미 갖고 있으면 문제는 다시 보내지 않음
    if (req.query.have && req.query.have === subj + ':' + ver) bankSame = true;
    else bank = await getBank(subj);
  }
  const appInfo = subj ? (appInfos[subj] || { key: subj, title: subj, exams: [], categoryOrder: [] }) : { title: '변시짱' };
  const emptySettings = { lastSubject: null, lastIndex: {}, lastId: {} };
  if (!username) {
    return sendJson(req, res, { app: appInfo, subj, subjects, bank, bankSame, bankVer: subj ? subj + ':' + ver : null, user: null, stats: {}, bookmarks: [], finalChecks: [], mastered: [], notes: {}, settings: emptySettings });
  }
  const [sr, br, setr, fr, mr] = await Promise.all([
    subj ? q(`SELECT s.* FROM user_stats s JOIN questions qq ON qq.id = s.question_id WHERE s.username = $1 AND qq.app = $2`, [username, subj])
         : Promise.resolve({ rows: [] }),
    q(`SELECT question_id FROM user_bookmarks WHERE username = $1`, [username]),
    q(`SELECT settings_json FROM user_settings WHERE username = $1`, [username]),
    q(`SELECT question_id FROM user_finalcheck WHERE username = $1`, [username]),
    q(`SELECT question_id FROM user_mastered WHERE username = $1`, [username])
  ]);
  const stats = {}, notes = {};
  sr.rows.forEach(s => {
    stats[s.question_id] = { attempts: s.attempts, correct: s.correct, wrong: s.wrong, last: s.last, streak: s.streak || 0 };
    if (s.note) notes[s.question_id] = s.note;
  });
  const bookmarks = br.rows.map(b => b.question_id);
  let settings = emptySettings;
  if (setr.rows[0] && setr.rows[0].settings_json) { try { settings = JSON.parse(setr.rows[0].settings_json); } catch (e) {} }
  sendJson(req, res, { app: appInfo, subj, subjects, bank, bankSame, bankVer: subj ? subj + ':' + ver : null, user: username, isAdmin: username === ADMIN_NAME, stats, bookmarks, finalChecks: fr.rows.map(x => x.question_id), mastered: mr.rows.map(x => x.question_id), notes, settings });
}));

// 2-1. 계정 생성 (이미 있는 아이디면 거절, 생성 기록 저장)
async function issueToken(res, username, isNew) {
  const token = crypto.randomBytes(32).toString('hex');
  await q(`INSERT INTO sessions (token, username, created_at) VALUES ($1, $2, $3)`, [token, username, new Date().toISOString()]);
  res.json({ success: true, isNew, username, token });
}

app.post('/api/auth/register', wrap(async (req, res) => {
  const username = String((req.body || {}).username || '').trim();
  const password = String((req.body || {}).password || '');
  if (!username || !password) return res.status(400).json({ error: '닉네임과 비밀번호를 모두 입력하세요.' });
  if (username.length > 20) return res.status(400).json({ error: '닉네임은 20자 이내로 입력하세요.' });
  if (!/^\d{6}$/.test(password)) return res.status(400).json({ error: '비밀번호는 숫자 6자리로 입력하세요.' });
  const now = new Date().toISOString();
  const ins = await q(`INSERT INTO users (username, password, created_at) VALUES ($1, $2, $3) ON CONFLICT (username) DO NOTHING`,
    [username, hashPassword(password), now]);
  if (ins.rowCount === 0) return res.status(409).json({ error: '이미 사용 중인 닉네임입니다. 다른 닉네임을 입력하세요.' });
  await q(`INSERT INTO account_log (username, created_at, ip, user_agent) VALUES ($1, $2, $3, $4)`,
    [username, now, String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || ''), String(req.headers['user-agent'] || '')]);
  await issueToken(res, username, true);
}));

// 2-2. 로그인 (등록된 계정만)
app.post('/api/auth/login', wrap(async (req, res) => {
  const username = String((req.body || {}).username || '').trim();
  const password = String((req.body || {}).password || '');
  if (!username || !password) return res.status(400).json({ error: '닉네임과 비밀번호를 모두 입력하세요.' });
  const r = await q(`SELECT * FROM users WHERE username = $1`, [username]);
  const row = r.rows[0];
  if (!row) return res.status(401).json({ error: '등록되지 않은 닉네임입니다. 먼저 계정을 만드세요.' });
  if (!verifyPassword(password, row.password)) return res.status(401).json({ error: '비밀번호가 일치하지 않습니다.' });
  if (!row.password.startsWith('scrypt$')) await q(`UPDATE users SET password = $1 WHERE username = $2`, [hashPassword(password), username]);
  await issueToken(res, username, false);
}));

// 로그아웃 (토큰 폐기)
app.post('/api/auth/logout', wrap(async (req, res) => {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (token) await q(`DELETE FROM sessions WHERE token = $1`, [token]);
  res.json({ success: true });
}));

// 3-1. 문제 새로 등록 (로그인 필수)
app.post('/api/question', requireAuth, wrap(async (req, res) => {
  const x = req.body || {};
  const now = new Date().toISOString();
  await upsertQuestions([[
    String(x.id), x.number || '1', x.group || '', x.subject || '',
    JSON.stringify(x.categoryPath || ['기본단원']), x.category || '',
    x.type || 'ox', x.text || '', JSON.stringify(x.choices || []),
    x.answer || '', x.explanation || '', x.incomplete ? 1 : 0, x.sourcePages || '',
    req.user, now, JSON.stringify(x.meta || {}), SUBJ_KEYS.has((x.meta || {}).app) ? x.meta.app : 'sangbeop2026'
  ]]);
  res.json({ success: true, updatedBy: req.user, updatedAt: now });
}));

// 3-2. 문제 수정 (로그인 필수, 최종 수정자 기록)
app.put('/api/question/:id', requireAuth, wrap(async (req, res) => {
  const { id } = req.params;
  const x = req.body || {};
  const now = new Date().toISOString();
  const r = await q(`SELECT * FROM questions WHERE id = $1`, [id]);
  const row = r.rows[0];
  if (!row) return res.status(404).json({ error: '이미 삭제되었거나 존재하지 않는 문제입니다.' });
  const text = x.text !== undefined ? String(x.text) : row.text;
  const answer = x.answer !== undefined ? String(x.answer) : row.answer;
  const explanation = x.explanation !== undefined ? String(x.explanation) : row.explanation;
  const choices = Array.isArray(x.choices) ? JSON.stringify(x.choices) : row.choices;
  let meta = {};
  if (row.meta) { try { meta = JSON.parse(row.meta) || {}; } catch (e) {} }
  if (x.brief !== undefined) {
    const br = String(x.brief).trim();
    if (br) meta.brief = br; else delete meta.brief;
    delete meta.aiBrief; delete meta.review;
    meta.briefEdited = true;
  }
  if (x.hidden !== undefined) {
    if (x.hidden) { meta.hidden = true; meta.userHidden = true; }
    else { delete meta.hidden; delete meta.userHidden; }
  }
  invalidateBank();
  const u = await q(`UPDATE questions SET text = $1, answer = $2, explanation = $3, choices = $4, updated_by = $5, updated_at = $6, meta = $7 WHERE id = $8 RETURNING *`,
    [text, answer, explanation, choices, req.user, now, JSON.stringify(meta), id]);
  res.json({ success: true, question: rowToQuestion(u.rows[0]) });
}));

// 4. 문제 삭제 (로그인 필수)
app.delete('/api/question/:id', requireAuth, wrap(async (req, res) => {
  const { id } = req.params;
  await q(`DELETE FROM questions WHERE id = $1`, [id]);
  invalidateBank();
  await q(`DELETE FROM user_stats WHERE question_id = $1`, [id]);
  await q(`DELETE FROM user_bookmarks WHERE question_id = $1`, [id]);
  await q(`DELETE FROM user_finalcheck WHERE question_id = $1`, [id]);
  await q(`DELETE FROM user_mastered WHERE question_id = $1`, [id]);
  res.json({ success: true });
}));

// 5. 풀이 통계 업데이트 (본인 계정, 연속 정답·날짜별 집계 포함)
app.post('/api/stats', requireAuth, wrap(async (req, res) => {
  const username = req.user;
  const { id, isCorrect, settings, subj } = req.body || {};
  const now = new Date().toISOString();
  const c = isCorrect ? 1 : 0, w = isCorrect ? 0 : 1;
  for (const qid of withPartners(id)) await q(`
    INSERT INTO user_stats (username, question_id, attempts, correct, wrong, last, streak)
    VALUES ($1, $2, 1, $3, $4, $5, $3)
    ON CONFLICT (username, question_id) DO UPDATE SET
      attempts = user_stats.attempts + 1,
      correct = user_stats.correct + $3,
      wrong = user_stats.wrong + $4,
      last = $5,
      streak = CASE WHEN $3 = 1 THEN COALESCE(user_stats.streak, 0) + 1 ELSE 0 END`,
    [username, qid, c, w, now]);
  if (SUBJ_KEYS.has(String(subj || ''))) {
    await q(`INSERT INTO user_daily_subj (username, day, subj, attempts, correct) VALUES ($1, $2, $3, 1, $4)
      ON CONFLICT (username, day, subj) DO UPDATE SET attempts = user_daily_subj.attempts + 1, correct = user_daily_subj.correct + $4`,
      [username, kstDay(), String(subj), c]);
  }
  await q(`
    INSERT INTO user_daily (username, day, attempts, correct) VALUES ($1, $2, 1, $3)
    ON CONFLICT (username, day) DO UPDATE SET attempts = user_daily.attempts + 1, correct = user_daily.correct + $3`,
    [username, kstDay(), c]);
  if (settings) {
    await q(`INSERT INTO user_settings (username, settings_json) VALUES ($1, $2) ON CONFLICT (username) DO UPDATE SET settings_json = EXCLUDED.settings_json`,
      [username, JSON.stringify(settings)]);
  }
  res.json({ success: true });
}));

// 테스트 공유 코드: 한 사람이 만든 테스트 설정(문제 목록·시간)을 코드로 저장, 다른 사람이 코드로 같은 테스트 시작
app.post('/api/testcode', requireAuth, wrap(async (req, res) => {
  const c = (req.body || {}).config || {};
  const ids = Array.isArray(c.ids) ? c.ids.map(String).slice(0, 500) : [];
  if (!ids.length) return res.status(400).json({ error: '문제 목록이 비었습니다' });
  const config = { ids, minutes: Math.max(1, Math.min(300, parseInt(c.minutes, 10) || 30)),
    subj: SUBJ_KEYS.has(String(c.subj || '')) ? String(c.subj) : null,
    group: ['공법', '민사법', '형사법'].includes(c.group) ? c.group : null,
    type: c.type === 'mcq' ? 'mcq' : 'ox', label: String(c.label || '').slice(0, 80) };
  for (let i = 0; i < 20; i++) {
    const code = String(crypto.randomInt(100000, 1000000));
    const r = await q(`INSERT INTO test_codes (code, created_by, created_at, config) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING`,
      [code, req.user, new Date().toISOString(), JSON.stringify(config)]);
    if (r.rowCount) return res.json({ success: true, code });
  }
  res.status(500).json({ error: '코드를 만들지 못했습니다' });
}));
app.get('/api/testcode/:code', requireAuth, wrap(async (req, res) => {
  const r = await q(`SELECT created_by, created_at, config FROM test_codes WHERE code = $1`, [String(req.params.code || '').trim()]);
  if (!r.rows[0]) return res.status(404).json({ error: '없는 코드입니다' });
  let config = {}; try { config = JSON.parse(r.rows[0].config); } catch (e) {}
  res.json({ success: true, config, by: r.rows[0].created_by, at: r.rows[0].created_at });
}));

// 5-1. 설정 저장 (오답 졸업 기준 등)
app.post('/api/settings', requireAuth, wrap(async (req, res) => {
  const settings = (req.body || {}).settings;
  if (!settings || typeof settings !== 'object') return res.status(400).json({ error: 'settings 필요' });
  await q(`INSERT INTO user_settings (username, settings_json) VALUES ($1, $2) ON CONFLICT (username) DO UPDATE SET settings_json = EXCLUDED.settings_json`,
    [req.user, JSON.stringify(settings)]);
  res.json({ success: true });
}));

// 5-2. 날짜별 풀이 수·정답률 (본인 계정)
// 전 과목 학습기록(백업·내보내기용)
app.get('/api/mystudy', requireAuth, wrap(async (req, res) => {
  const u = req.user;
  const [sr, br, dr, dsr, setr, fr, mr] = await Promise.all([
    q(`SELECT * FROM user_stats WHERE username = $1`, [u]),
    q(`SELECT question_id FROM user_bookmarks WHERE username = $1`, [u]),
    q(`SELECT day, attempts, correct FROM user_daily WHERE username = $1 ORDER BY day DESC`, [u]),
    q(`SELECT day, subj, attempts, correct FROM user_daily_subj WHERE username = $1 ORDER BY day DESC, subj`, [u]),
    q(`SELECT settings_json FROM user_settings WHERE username = $1`, [u]),
    q(`SELECT question_id FROM user_finalcheck WHERE username = $1`, [u]),
    q(`SELECT question_id FROM user_mastered WHERE username = $1`, [u])
  ]);
  const stats = {}, notes = {};
  sr.rows.forEach(s => {
    stats[s.question_id] = { attempts: s.attempts, correct: s.correct, wrong: s.wrong, last: s.last, streak: s.streak || 0 };
    if (s.note) notes[s.question_id] = s.note;
  });
  let settings = {};
  if (setr.rows[0] && setr.rows[0].settings_json) { try { settings = JSON.parse(setr.rows[0].settings_json); } catch (e) {} }
  sendJson(req, res, { stats, notes, bookmarks: br.rows.map(b => b.question_id), finalChecks: fr.rows.map(x => x.question_id), mastered: mr.rows.map(x => x.question_id), daily: dr.rows, dailySubj: dsr.rows, settings });
}));

app.get('/api/daily', requireAuth, wrap(async (req, res) => {
  const r = await q(`SELECT day, attempts, correct FROM user_daily WHERE username = $1 ORDER BY day DESC LIMIT 60`, [req.user]);
  const t = await q(`SELECT subj, attempts, correct FROM user_daily_subj WHERE username = $1 AND day = $2`, [req.user, kstDay()]);
  res.json({ today: kstDay(), days: r.rows, todayBySubj: t.rows });
}));

// 6. 북마크 토글
app.post('/api/bookmark', requireAuth, wrap(async (req, res) => {
  const { id, isBookmarked } = req.body || {};
  for (const qid of withPartners(id)) {
    if (isBookmarked) await q(`INSERT INTO user_bookmarks (username, question_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.user, qid]);
    else await q(`DELETE FROM user_bookmarks WHERE username = $1 AND question_id = $2`, [req.user, qid]);
  }
  res.json({ success: true });
}));

// 6-1. 막판체크 토글
app.post('/api/finalcheck', requireAuth, wrap(async (req, res) => {
  const { id, on } = req.body || {};
  for (const qid of withPartners(id)) {
    if (on) await q(`INSERT INTO user_finalcheck (username, question_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.user, qid]);
    else await q(`DELETE FROM user_finalcheck WHERE username = $1 AND question_id = $2`, [req.user, qid]);
  }
  res.json({ success: true });
}));

// 6-2. 완벽 체크(다시 안 봐도 되는 문제) 토글 — 계정별 저장
app.post('/api/mastered', requireAuth, wrap(async (req, res) => {
  const { id, on } = req.body || {};
  for (const qid of withPartners(id)) {
    if (on) await q(`INSERT INTO user_mastered (username, question_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.user, qid]);
    else await q(`DELETE FROM user_mastered WHERE username = $1 AND question_id = $2`, [req.user, qid]);
  }
  res.json({ success: true });
}));
// 6-2b. 완벽이해 여러 문제 한 번에 추가 (테스트 결과에서 체크 후 저장)
app.post('/api/mastered/bulk', requireAuth, wrap(async (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.slice(0, 1000).map(String) : [];
  let n = 0;
  for (const id of ids) for (const qid of withPartners(id)) {
    const r = await q(`INSERT INTO user_mastered (username, question_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.user, qid]);
    n += r.rowCount || 0;
  }
  res.json({ success: true, added: n });
}));

// 6-3. 실전 테스트 이력
app.get('/api/testhistory', requireAuth, wrap(async (req, res) => {
  const subj = String(req.query.subj || '');
  const r = await q(`SELECT id, created_at, summary FROM user_test_history WHERE username = $1 AND subj = $2 ORDER BY id DESC LIMIT 300`, [req.user, subj]);
  res.json({ items: r.rows.map(x => Object.assign({ id: x.id, at: x.created_at }, JSON.parse(x.summary || '{}'))) });
}));
app.get('/api/testhistory/:id', requireAuth, wrap(async (req, res) => {
  const r = await q(`SELECT id, created_at, summary, data FROM user_test_history WHERE username = $1 AND id = $2`, [req.user, parseInt(req.params.id, 10) || 0]);
  if (!r.rows.length) return res.status(404).json({ error: '없는 기록입니다.' });
  const x = r.rows[0];
  res.json(Object.assign({ id: x.id, at: x.created_at }, JSON.parse(x.summary || '{}'), { items: JSON.parse(x.data || '[]') }));
}));
app.post('/api/testhistory', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const subj = String(b.subj || '');
  const items = Array.isArray(b.items) ? b.items.slice(0, 2000) : [];
  const summary = b.summary && typeof b.summary === 'object' ? b.summary : {};
  const r = await q(`INSERT INTO user_test_history (username, subj, created_at, summary, data) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [req.user, subj, new Date().toISOString(), JSON.stringify(summary), JSON.stringify(items)]);
  res.json({ success: true, id: r.rows[0].id });
}));
app.delete('/api/testhistory/:id', requireAuth, wrap(async (req, res) => {
  await q(`DELETE FROM user_test_history WHERE username = $1 AND id = $2`, [req.user, parseInt(req.params.id, 10) || 0]);
  res.json({ success: true });
}));

// 7. 메모 저장
app.post('/api/note', requireAuth, wrap(async (req, res) => {
  const { id, note } = req.body || {};
  for (const qid of withPartners(id)) await q(`INSERT INTO user_stats (username, question_id, note) VALUES ($1, $2, $3)
           ON CONFLICT (username, question_id) DO UPDATE SET note = EXCLUDED.note`, [req.user, qid, String(note || '')]);
  res.json({ success: true });
}));

// 8. JSON 일괄 병합 (로그인 필수)
app.post('/api/import', requireAuth, wrap(async (req, res) => {
  const { questions } = req.body || {};
  if (!Array.isArray(questions)) return res.status(400).json({ error: 'questions array required' });
  const now = new Date().toISOString();
  const rows = questions.map((x, i) => [
    String(x.id || `import-${Date.now()}-${i}`), String(x.number || i + 1), x.group || '', x.subject || '',
    JSON.stringify(x.categoryPath || ['기본단원']), x.category || '기본단원',
    x.type === 'ox' ? 'ox' : 'mcq', x.text || '', JSON.stringify(x.choices || []),
    x.answer || '', x.explanation || '', x.incomplete ? 1 : 0, x.sourcePages || '', req.user, now, JSON.stringify(x.meta || {}),
    SUBJ_KEYS.has((x.meta || {}).app) ? x.meta.app : 'sangbeop2026'
  ]);
  await upsertQuestions(rows);
  res.json({ success: true, count: questions.length });
}));

// 9. 학습기록 초기화 (본인 계정만)
app.post('/api/reset-progress', requireAuth, wrap(async (req, res) => {
  const u = req.user;
  await q(`DELETE FROM user_stats WHERE username = $1`, [u]);
  await q(`DELETE FROM user_bookmarks WHERE username = $1`, [u]);
  await q(`DELETE FROM user_finalcheck WHERE username = $1`, [u]);
  await q(`DELETE FROM user_mastered WHERE username = $1`, [u]);
  await q(`DELETE FROM user_daily WHERE username = $1`, [u]);
  await q(`DELETE FROM user_daily_subj WHERE username = $1`, [u]);
  await q(`DELETE FROM user_settings WHERE username = $1`, [u]);
  res.json({ success: true });
}));

// ---------- 관리자 ----------
// 계정 목록 + 이용 현황
app.get('/api/admin/users', requireAdmin, wrap(async (req, res) => {
  const today = kstDay();
  const r = await q(`
    SELECT u.username, u.created_at,
      COALESCE(s.attempts, 0) AS attempts, COALESCE(s.correct, 0) AS correct, s.last_at,
      COALESCE(d.attempts, 0) AS today_attempts, COALESCE(d.correct, 0) AS today_correct,
      COALESCE(w.days, 0) AS active_days
    FROM users u
    LEFT JOIN (SELECT username, SUM(attempts) AS attempts, SUM(correct) AS correct, MAX(last) AS last_at FROM user_stats GROUP BY username) s ON s.username = u.username
    LEFT JOIN (SELECT username, attempts, correct FROM user_daily WHERE day = $1) d ON d.username = u.username
    LEFT JOIN (SELECT username, COUNT(*) AS days FROM user_daily GROUP BY username) w ON w.username = u.username
    ORDER BY u.created_at ASC`, [today]);
  res.json({ today, users: r.rows.map(x => ({
    username: x.username, createdAt: x.created_at, lastAt: x.last_at,
    attempts: Number(x.attempts), correct: Number(x.correct),
    todayAttempts: Number(x.today_attempts), todayCorrect: Number(x.today_correct), activeDays: Number(x.active_days),
    isAdmin: x.username === ADMIN_NAME
  })) });
}));

// 특정 계정의 날짜별 기록
app.get('/api/admin/user-daily', requireAdmin, wrap(async (req, res) => {
  const name = String(req.query.username || '');
  const r = await q(`SELECT day, attempts, correct FROM user_daily WHERE username = $1 ORDER BY day DESC LIMIT 60`, [name]);
  res.json({ days: r.rows });
}));

// 비밀번호 초기화 (숫자 6자리)
app.post('/api/admin/reset-password', requireAdmin, wrap(async (req, res) => {
  const name = String((req.body || {}).username || '');
  const pw = String((req.body || {}).password || '');
  if (!/^\d{6}$/.test(pw)) return res.status(400).json({ error: '비밀번호는 숫자 6자리로 입력하세요.' });
  const r = await q(`UPDATE users SET password = $1 WHERE username = $2`, [hashPassword(pw), name]);
  if (!r.rowCount) return res.status(404).json({ error: '없는 계정입니다.' });
  await q(`DELETE FROM sessions WHERE username = $1`, [name]);
  res.json({ success: true });
}));

// 계정 삭제 (관리자 계정은 삭제 불가)
app.post('/api/admin/delete-user', requireAdmin, wrap(async (req, res) => {
  const name = String((req.body || {}).username || '');
  if (name === ADMIN_NAME) return res.status(400).json({ error: '관리자 계정은 삭제할 수 없습니다.' });
  for (const t of ['user_stats', 'user_bookmarks', 'user_finalcheck', 'user_mastered', 'user_daily', 'user_daily_subj', 'user_settings', 'user_test_history', 'sessions']) {
    await q(`DELETE FROM ${t} WHERE username = $1`, [name]);
  }
  const r = await q(`DELETE FROM users WHERE username = $1`, [name]);
  if (!r.rowCount) return res.status(404).json({ error: '없는 계정입니다.' });
  res.json({ success: true });
}));

// 사이트에서 수정한 문제를 원본(데이터 파일)으로 되돌리기
app.post('/api/admin/restore-question', requireAdmin, wrap(async (req, res) => {
  const id = String((req.body || {}).id || '');
  const cur = await q(`SELECT app FROM questions WHERE id = $1`, [id]);
  const appKey = (cur.rows[0] && cur.rows[0].app) || 'sangbeop2026';
  let data;
  try { data = JSON.parse(fs.readFileSync(subjFile(appKey), 'utf8')); } catch (e) { return res.status(500).json({ error: '데이터 파일을 읽지 못했습니다.' }); }
  const x = data.questions.find(v => v.id === id);
  if (!x) return res.status(404).json({ error: '원본 데이터에 없는 문제입니다(사이트에서 직접 추가한 문제).' });
  const now = new Date().toISOString();
  await upsertQuestions([[x.id, x.number, x.group, x.subject, JSON.stringify(x.categoryPath), x.category, x.type, x.text,
    JSON.stringify(x.choices || []), x.answer, x.explanation, 0, x.sourcePages || '', SEED_USER, now, JSON.stringify(x.meta || {}), appKey]]);
  await q(`INSERT INTO seed_rows (id, seeded_at) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET seeded_at = EXCLUDED.seeded_at`, [x.id, now]);
  const r = await q(`SELECT * FROM questions WHERE id = $1`, [x.id]);
  res.json({ success: true, question: rowToQuestion(r.rows[0]) });
}));

// ---------- 시작 ----------
(async () => {
  try {
    await initDb();
    await seedAll();
  } catch (e) {
    console.error('DB 초기화 실패:', e.message);
  }
  app.listen(PORT, '0.0.0.0', () => console.log(`변시짱 서버 가동 중: 포트 ${PORT}`));
})();
