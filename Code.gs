/**
 * 회계 장부 — 영수증 읽기(Claude API 중계) + 가입 신청 카카오톡 알림
 * 스크립트 속성
 *   ANTHROPIC_API_KEY : Claude API 키
 *   KAKAO_REST_KEY    : 카카오 REST API 키
 *   KAKAO_CLIENT_SECRET : (카카오 앱에서 Client Secret을 켠 경우만)
 *   NOTIFY_EMAIL      : (선택) 알림 메일 받을 주소. 없으면 이 스크립트 소유자 Gmail
 *   KAKAO_REFRESH     : 자동 저장됨 (다시 연결하려면 이 속성을 지우고 ?kakao=login 접속)
 * 수정 후: 배포 → 배포 관리 → 연필 → 버전 "새 버전" → 배포 (URL 그대로)
 */
const WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbxq4x9oKFnPN8Cho2ubgUMW2ApKDco-pH_jJpDC4iMp82lIxn8zPrGihjV6kKKq8kiB/exec';
const SITE_URL = 'https://ksm3228.github.io/committe-budget/';
const DAILY_NOTIFY_LIMIT = 30;        // 하루 최대 알림 수 (도배 방지)
const FIREBASE_API_KEY = 'AIzaSyC0-DoZOQNDIA8K09p5MgzebtjXLmMC-bA';
const PROJECT_ID = 'committe-budget';
const MODEL = 'claude-haiku-5-5';     // 더 정확하게: 'claude-sonnet-5-5'
const HOURLY_LIMIT = 60;              // 회원 1명당 1시간 최대 횟수

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.kakao === 'login') return kakaoLoginPage();
  if (p.diag) return out({ kakao: !!prop('KAKAO_REFRESH'), recent: JSON.parse(prop('DIAG') || '[]') });
  if (p.code || p.error) return kakaoCallback(p);
  return out({ ok: true, msg: '회계 장부 서버', kakao: !!prop('KAKAO_REFRESH') });
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents || '{}');
    if (req.action === 'signup') {
      let r; try { r = notifySignup(req.idToken); } catch (er) { r = { ok: false, error: String(er.message || er) }; }
      saveDiag(r);   // ?diag=1 로 확인
      return out(r);
    }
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

/* ===== 가입 신청 알림 ===== */
function notifySignup(idToken) {
  const uid = tokenUid(idToken);
  const d = UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents/users/' + uid, {
    headers: { Authorization: 'Bearer ' + idToken }, muteHttpExceptions: true });
  if (d.getResponseCode() !== 200) throw new Error('회원 정보 없음');
  const dj = JSON.parse(d.getContentText()), f = dj.fields || {};
  if (!(f.role && f.role.stringValue === 'pending')) return { ok: true, skipped: 'not pending' };

  // 같은 신청에는 한 번만 (삭제 후 재가입하면 회원 문서 생성 시각이 달라 다시 알림)
  const props = PropertiesService.getScriptProperties(), nkey = 'notified_' + uid + '_' + (dj.createTime || '');
  if (props.getProperty(nkey)) return { ok: true, skipped: 'already' };
  const dayKey = 'cnt_' + Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd');
  const cache = CacheService.getScriptCache(), n = +(cache.get(dayKey) || 0);
  if (n >= DAILY_NOTIFY_LIMIT) return { ok: true, skipped: 'limit' };
  cache.put(dayKey, String(n + 1), 21600);

  const name = (f.name && f.name.stringValue) || '', email = (f.email && f.email.stringValue) || '';
  const when = Utilities.formatDate(new Date(), 'Asia/Seoul', 'M월 d일 HH:mm');
  const res = { ok: true };
  try { kakaoSend('[회계 장부] 새 가입 신청\n' + name + ' (' + email + ')\n' + when + '\n\n회원 탭에서 승인해 주세요.', SITE_URL, '승인하러 가기'); res.kakao = 'sent'; }
  catch (er) { res.kakao = String(er.message || er); }
  try { mailSignup(name, email, when); res.mail = 'sent'; }
  catch (er) { res.mail = String(er.message || er); }
  if (res.kakao !== 'sent' && res.mail !== 'sent') { res.ok = false; return res; }   // 둘 다 실패하면 다음 신청 때 다시 시도
  props.setProperty(nkey, '1');
  return res;
}
function tokenUid(idToken) {
  if (!idToken) throw new Error('로그인이 필요합니다.');
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: idToken }), muteHttpExceptions: true });
  const j = JSON.parse(r.getContentText());
  const uid = j.users && j.users[0] && j.users[0].localId;
  if (!uid) throw new Error('로그인 정보가 올바르지 않습니다.');
  return uid;
}

/* ===== Gmail 알림 ===== */
function notifyTo() { return prop('NOTIFY_EMAIL') || Session.getEffectiveUser().getEmail(); }
function mailSignup(name, email, when) {
  const html = '<div style="font-family:sans-serif;font-size:15px;line-height:1.7">'
    + '<b>회계 장부에 새 가입 신청이 들어왔습니다.</b><br><br>'
    + '이름: ' + esc(name) + '<br>이메일: ' + esc(email) + '<br>시간: ' + esc(when) + '<br><br>'
    + '<a href="' + SITE_URL + '" style="display:inline-block;background:#2f6fed;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">승인하러 가기</a></div>';
  MailApp.sendEmail({ to: notifyTo(), subject: '[회계 장부] 새 가입 신청 - ' + name, htmlBody: html, name: '회계 장부' });
}
function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
/* 편집기에서 실행: 메일 권한 승인 + 테스트 */
function testMail() { mailSignup('테스트', 'test@example.com', Utilities.formatDate(new Date(), 'Asia/Seoul', 'M월 d일 HH:mm')); }

/* 최근 가입 알림 결과 10건 (이름·이메일 없이) */
function saveDiag(r) {
  try {
    const props = PropertiesService.getScriptProperties();
    const l = JSON.parse(props.getProperty('DIAG') || '[]');
    l.unshift({ t: Utilities.formatDate(new Date(), 'Asia/Seoul', 'MM-dd HH:mm:ss'), r: r });
    props.setProperty('DIAG', JSON.stringify(l.slice(0, 10)));
  } catch (e) {}
}

/* ===== 카카오톡 나에게 보내기 ===== */
function prop(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function kakaoAuthUrl(state) {
  return 'https://kauth.kakao.com/oauth/authorize?response_type=code&scope=talk_message&client_id=' + encodeURIComponent(prop('KAKAO_REST_KEY'))
    + '&redirect_uri=' + encodeURIComponent(WEB_APP_URL) + '&state=' + state;
}
function page(html) {
  return HtmlService.createHtmlOutput('<meta name="viewport" content="width=device-width,initial-scale=1"><div style="font-family:sans-serif;padding:24px;line-height:1.7;font-size:16px">' + html + '</div>')
    .setTitle('카카오톡 알림 연결').setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
function kakaoLoginPage() {
  if (!prop('KAKAO_REST_KEY')) return page('스크립트 속성에 <b>KAKAO_REST_KEY</b>를 먼저 넣어주세요.');
  if (prop('KAKAO_REFRESH')) return page('이미 카카오톡이 연결되어 있습니다.<br>다시 연결하려면 스크립트 속성에서 <b>KAKAO_REFRESH</b>를 지운 뒤 다시 접속하세요.');
  const state = Utilities.getUuid();
  CacheService.getScriptCache().put('kstate_' + state, '1', 600);
  return page('<b>회계 장부 가입 알림</b>을 받을 카카오 계정으로 로그인하세요.<br><br><a href="' + kakaoAuthUrl(state) + '" target="_top" style="display:inline-block;background:#FEE500;color:#000;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:700">카카오로 연결하기</a>');
}
function kakaoCallback(p) {
  if (p.error) return page('연결이 취소되었습니다: ' + p.error);
  const cache = CacheService.getScriptCache();
  if (!p.state || !cache.get('kstate_' + p.state)) return page('연결 시간이 지났습니다. 처음부터 다시 해주세요.');
  cache.remove('kstate_' + p.state);
  if (prop('KAKAO_REFRESH')) return page('이미 연결되어 있습니다.');
  const payload = { grant_type: 'authorization_code', client_id: prop('KAKAO_REST_KEY'), redirect_uri: WEB_APP_URL, code: p.code };
  if (prop('KAKAO_CLIENT_SECRET')) payload.client_secret = prop('KAKAO_CLIENT_SECRET');
  const r = UrlFetchApp.fetch('https://kauth.kakao.com/oauth/token', { method: 'post', payload: payload, muteHttpExceptions: true });
  const j = JSON.parse(r.getContentText());
  if (!j.refresh_token) return page('연결 실패: ' + (j.error_description || r.getContentText()));
  PropertiesService.getScriptProperties().setProperty('KAKAO_REFRESH', j.refresh_token);
  cache.put('kakao_access', j.access_token, Math.max(60, (j.expires_in || 3600) - 300));
  try { kakaoSend('[회계 장부] 카카오톡 알림이 연결되었습니다. ✅\n새 가입 신청이 들어오면 여기로 알려드립니다.', SITE_URL, '장부 열기'); }
  catch (err) { return page('연결은 됐지만 테스트 메시지 전송 실패: ' + err.message + '<br>카카오 앱의 <b>플랫폼 → Web</b>에 ' + SITE_URL.replace(/\/committe-budget\/$/, '') + ' 등록을 확인하세요.'); }
  return page('✅ 연결 완료! 카카오톡 <b>나와의 채팅</b>에 테스트 메시지를 보냈습니다.<br>이 창은 닫아도 됩니다.');
}
function kakaoAccess() {
  const cache = CacheService.getScriptCache();
  const c = cache.get('kakao_access'); if (c) return c;
  const rt = prop('KAKAO_REFRESH'); if (!rt) throw new Error('카카오톡 미연결');
  const payload = { grant_type: 'refresh_token', client_id: prop('KAKAO_REST_KEY'), refresh_token: rt };
  if (prop('KAKAO_CLIENT_SECRET')) payload.client_secret = prop('KAKAO_CLIENT_SECRET');
  const r = UrlFetchApp.fetch('https://kauth.kakao.com/oauth/token', { method: 'post', payload: payload, muteHttpExceptions: true });
  const j = JSON.parse(r.getContentText());
  if (!j.access_token) throw new Error('카카오 토큰 갱신 실패: ' + (j.error_description || r.getResponseCode()));
  if (j.refresh_token) PropertiesService.getScriptProperties().setProperty('KAKAO_REFRESH', j.refresh_token);   // 만료 1개월 전부터 새로 발급됨
  cache.put('kakao_access', j.access_token, Math.max(60, (j.expires_in || 3600) - 300));
  return j.access_token;
}
function kakaoSend(text, url, btn) {
  const tpl = { object_type: 'text', text: text, link: { web_url: url, mobile_web_url: url }, button_title: btn || '열기' };
  const r = UrlFetchApp.fetch('https://kapi.kakao.com/v2/api/talk/memo/default/send', {
    method: 'post', headers: { Authorization: 'Bearer ' + kakaoAccess() }, payload: { template_object: JSON.stringify(tpl) }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('카카오 전송 실패: ' + r.getContentText());
}
/* 편집기에서 직접 실행해 보는 테스트 */
function testKakao() { kakaoSend('[회계 장부] 테스트 알림입니다.', SITE_URL, '장부 열기'); }
/* 카카오 리프레시 토큰 유지용 (트리거: 매주 1회 권장) */
function keepKakaoAlive() { CacheService.getScriptCache().remove('kakao_access'); kakaoAccess(); }

function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
