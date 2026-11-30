/**
 * 회계 장부 — 영수증 읽기 (Claude API 중계)
 * 1) 프로젝트 설정(톱니) → 스크립트 속성 → ANTHROPIC_API_KEY 에 Claude API 키 저장
 * 2) 배포 → 새 배포 → 웹 앱 / 실행: 나 / 액세스: 모든 사용자 → 웹 앱 URL을 index.html의 GAS_URL에 넣기
 */
const FIREBASE_API_KEY = 'AIzaSyC0-DoZOQNDIA8K09p5MgzebtjXLmMC-bA';
const PROJECT_ID = 'committe-budget';
const MODEL = 'claude-haiku-5-5';     // 더 정확하게: 'claude-sonnet-5-5'
const HOURLY_LIMIT = 60;              // 회원 1명당 1시간 최대 횟수

function doGet() { return out({ ok: true, msg: '회계 장부 영수증 읽기 서버' }); }

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents || '{}');
    const user = checkUser(req.idToken);
    if (!req.image) throw new Error('사진이 없습니다.');
    if (req.image.length > 1500000) throw new Error('사진이 너무 큽니다.');

    const cache = CacheService.getScriptCache(), key = 'n_' + user.uid;
    const n = +(cache.get(key) || 0);
    if (n >= HOURLY_LIMIT) throw new Error('잠시 후 다시 시도하세요. (시간당 ' + HOURLY_LIMIT + '회)');
    cache.put(key, String(n + 1), 3600);

    return out({ ok: true, data: askClaude(req.image, req.mediaType || 'image/jpeg', req.cats || {}, req.methods || []) });
  } catch (err) {
    return out({ ok: false, error: String(err.message || err) });
  }
}

/* Firebase 로그인 확인 + 관리자/회계 담당만 허용 */
function checkUser(idToken) {
  if (!idToken) throw new Error('로그인이 필요합니다.');
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: idToken }), muteHttpExceptions: true });
  const j = JSON.parse(r.getContentText());
  const uid = j.users && j.users[0] && j.users[0].localId;
  if (!uid) throw new Error('로그인 정보가 올바르지 않습니다. 다시 로그인하세요.');

  const d = UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents/users/' + uid, {
    headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
  if (d.getResponseCode() !== 200) throw new Error('회원 정보를 확인할 수 없습니다.');
  const f = JSON.parse(d.getContentText()).fields || {};
  const role = f.role && f.role.stringValue, tr = f.treasurer && f.treasurer.booleanValue;
  if (!(role === 'admin' || (role === 'member' && tr === true))) throw new Error('회계 담당만 사용할 수 있습니다.');
  return { uid: uid, role: role };
}

/* Claude에게 영수증 읽기 요청 */
function askClaude(b64, mediaType, cats, methods) {
  const apiKey = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!apiKey) throw new Error('서버에 Claude API 키가 설정되지 않았습니다.');
  const prompt =
    '이 영수증(또는 이체 내역·입금 화면) 사진을 읽고 아래 JSON 한 개만 출력하세요. 설명이나 코드블록 없이 JSON만.\n' +
    '{"date":"YYYY-MM-DD","amount":총결제금액정수,"store":"상호명","desc":"짧은 내용(상호 + 대표 품목)","type":"out 또는 in","category":"아래 목록 중 하나","method":"아래 목록 중 하나"}\n' +
    '- amount는 최종 결제(합계) 금액, 쉼표·원 없이 정수\n' +
    '- 일반 영수증은 type "out", 입금·후원 내역이면 "in"\n' +
    '- 지출 계정: ' + (cats.out || []).join(', ') + '\n' +
    '- 수입 계정: ' + (cats.in || []).join(', ') + '\n' +
    '- 결제 방법: ' + methods.join(', ') + ' (카드 결제 표시가 있으면 카드)\n' +
    '- 알 수 없는 값은 빈 문자열(amount는 0)';
  const r = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify({
      model: MODEL, max_tokens: 400,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: b64 } },
        { type: 'text', text: prompt } ] }]
    })
  });
  const j = JSON.parse(r.getContentText());
  if (r.getResponseCode() !== 200) throw new Error('Claude 오류: ' + ((j.error && j.error.message) || r.getResponseCode()));
  const text = (j.content || []).map(function (c) { return c.text || ''; }).join('');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('영수증을 읽지 못했습니다.');
  const d = JSON.parse(m[0]);
  d.amount = Math.round(+String(d.amount || 0).replace(/[^\d.]/g, '') || 0);
  return d;
}

function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
