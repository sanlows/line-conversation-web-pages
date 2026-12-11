import { WorkspaceAPI } from './workspace-api.js';
import { DriveClient, pickDriveFile, versionTips } from './drive.js';
import { openDB, get, put } from './db.js';
import { PUBLIC_CONFIG } from './public-config.js';
const el = id => document.getElementById(id), api = new WorkspaceAPI(), drive = new DriveClient();
el('client-id').value = PUBLIC_CONFIG.googleClientId;
el('picker-key').value = PUBLIC_CONFIG.googlePickerKey;
let currentOwner = 'local', stories = [], reports = [], snapshots = [], analysis = null, cursor = null, busy = false, active = null, epoch = 0;
const status = value => { el('workspace-status').textContent = value; };
const selected = () => { const s = stories.find(x => x.id === el('stories').value); if (!s) throw new Error('請先選擇故事'); return s; };
const range = () => { const from = el('from').value, to = el('to').value; if (from && to && from > to) throw new Error('開始日期不可晚於結束日期'); return { from, to }; };
const text = (tag, value) => { const n = document.createElement(tag); n.textContent = value; return n; };
const download = (blob, name) => { const a = document.createElement('a'), url = URL.createObjectURL(blob); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); };
const passphrase = (confirm = false) => { const p = el('passphrase').value; if (p.length < 12) throw new Error('復原密語至少需要 12 個字元'); if (confirm && p !== el('passphrase-again').value) throw new Error('兩次復原密語不一致'); return p; };
async function call(operation, args = {}) {
  active = api.run(operation, args, p => status(`${p.stage} ${p.records || p.minutes || p.bytes || ''}`));
  el('stop-job').disabled = !['import', 'analyze', 'read'].includes(operation);
  try { return await active.promise; } finally { active = null; el('stop-job').disabled = true; }
}
const messages = { HTTPS_REQUIRED_FOR_ENCRYPTION: '加密需要 HTTPS 或電腦 localhost。區網 HTTP 只能先測 W0。', DRIVE_RECONNECT_REQUIRED: 'Google 授權已到期或被撤銷，請重新連接。', REMOTE_VERSION_CHANGED: 'Drive 有較新的或競爭版本，已停止上傳；請先讀取版本。', CANCELLED: '已取消；上一個完成版本保留。', UNSORTED_SOURCE: '來源時間倒序，已停止；外部排序尚未實作。', DENSE_MINUTE_UNSUPPORTED: '單分鐘過密，已停止並保留原有故事。', TRANSACTION_ABORTED: '資料版本已改變或交易中止，未覆寫既有故事。', SAVE_REPORT_FIRST: '請先分析並保存固定報告。' };
function action(id, fn) {
  el(id).onclick = async () => {
    if (busy) { status('目前工作尚未完成，請稍候或取消。'); return; }
    busy = true;
    try { await fn(); } catch (e) {
      if (e.message === 'DRIVE_RECONNECT_REQUIRED') { clearAccount(); await refresh(); }
      status(messages[e.message] || `未完成：${e.message}`);
    }
    finally { busy = false; }
  };
}
async function refresh() {
  const previous = el('stories').value;
  stories = await call('list', { owner: currentOwner });
  el('stories').replaceChildren(...stories.map(s => { const o = text('option', `${s.title} · v${s.revision}${s.reports_only ? ' · 報告唯讀' : ''}`); o.value = s.id; return o; }));
  if (stories.some(s => s.id === previous)) el('stories').value = previous;
  await refreshReports();
}
async function refreshReports() {
  reports = (await call('reports')).filter(r => r.analysis.storyId === el('stories').value);
  el('reports').replaceChildren(...reports.map(r => { const o = text('option', `${r.analysis.title} · v${r.analysis.revision} · ${r.created}`); o.value = r.id; return o; }));
}
function clearView() { analysis = cursor = null; el('analysis').replaceChildren(); el('messages').replaceChildren(); el('import-result').textContent = '尚無整理結果'; el('save-report').disabled = el('next-page').disabled = true; el('read-info').textContent = ''; }
el('stories').onchange = () => { clearView(); refreshReports().catch(e => status(e.message)); };
function renderAnalysis(value) {
  analysis = value; const host = el('analysis'); host.replaceChildren(text('h3', `${value.title} · 固定資料版本 ${value.revision}`), text('p', `期間內 ${value.count.toLocaleString()} 筆；${value.options.from || '全部'} ～ ${value.options.to || '全部'}`));
  for (const member of value.people) {
    host.append(text('h4', member.name), text('p', `訊息 ${member.messages}；閒置後先開口 ${member.starts}；相鄰換人間隔中位數 ${member.median_gap_minutes ?? '無資料'} 分鐘`), text('p', member.words.map(([word, n]) => `${word}：${n}`).join('、')));
  }
  const table = document.createElement('table'); const heading = document.createElement('tr'); for (const name of ['日期', '訊息', '事件', '通話秒數']) heading.append(text('th', name)); table.append(heading);
  const entries = Object.entries(value.daily).sort((a, b) => a[0].localeCompare(b[0]));
  for (const [day, d] of entries.slice(-100)) { const tr = document.createElement('tr'); for (const v of [day, d.messages, d.events, d.call_seconds]) tr.append(text('td', v)); table.append(tr); }
  host.append(table, text('p', entries.length > 100 ? '畫面僅列最後 100 日，固定報告保留完整日資料。' : '每日數字保存於固定報告。'), text('p', `方法：${JSON.stringify(value.methods)}`)); el('save-report').disabled = false;
}
async function read(next = false) {
  const result = await call('read', { storyId: selected().id, ...range(), query: el('query').value, after: next ? cursor : null });
  cursor = result.after; if (!next) el('messages').replaceChildren();
  for (const row of result.items) { const card = document.createElement('article'); card.append(text('strong', `${row.stamp.replace('T', ' ')} · ${row.sender ?? '系統'}`), text('p', row.content)); el('messages').append(card); }
  el('next-page').disabled = result.done; el('read-info').textContent = `${result.items.length} 筆；檢查 ${result.scanned || 0} 筆${result.done ? '，已讀完條件範圍' : '，可接續下一批'}`; status('閱讀完成');
}
async function importBlob(blob) {
  const story = selected(); if (story.reports_only) throw new Error('報告副本不能加入來源，請建立新故事或匯入完整包。');
  const result = await call('import', { storyId: story.id, blob, aliases: JSON.parse(el('aliases').value || '{}'), confirmIdentity: el('confirm-identity').checked, preserveConflicts: el('preserve-conflicts').checked });
  el('import-result').textContent = JSON.stringify(result, null, 2); await refresh();
  status(result.status === 'needs_review' ? '需要確認身分／名字／序列；原有故事保留。調整確認選項後再整理同一份來源。' : result.status === 'no_change' ? '沒有新增內容，故事版本不變。' : '故事整理完成，可閱讀與分析。');
}
action('create-story', async () => { const story = await call('create', { title: el('story-title').value, owner: currentOwner }); await refresh(); el('stories').value = story.id; clearView(); status('故事已建立'); });
action('import-source', async () => { const file = el('source-file').files[0]; if (!file) throw new Error('請選擇 TXT'); await importBlob(file); });
action('drive-source', async () => {
  const doc = await pickDriveFile(el('client-id').value.trim(), drive.token, el('picker-key').value.trim());
  if (doc.sizeBytes && Number(doc.sizeBytes) > 256 * 1024 * 1024) throw new Error('FIRST_VERSION_SOURCE_LIMIT_256_MIB');
  const blob = await drive.download(doc.id); if (blob.size > 256 * 1024 * 1024) throw new Error('FIRST_VERSION_SOURCE_LIMIT_256_MIB'); await importBlob(blob);
});
action('read', () => read()); action('next-page', () => read(true));
action('analyze', async () => { renderAnalysis(await call('analyze', { storyId: selected().id, ...range() })); status('分析完成，尚未建立固定報告。'); });
action('save-report', async () => { if (!analysis) throw new Error('請先分析'); await call('save-report', analysis); await refreshReports(); status('固定報告已保存，新來源不會改寫它。'); });
action('open-report', async () => { const report = reports.find(r => r.id === el('reports').value); if (!report) throw new Error('請選擇報告'); renderAnalysis(report.analysis); status('已開啟保存的固定報告'); });
el('stop-job').onclick = () => { active?.cancel(); status('正在取消，等待暫存清理…'); };
async function exported() { return call('export', { storyId: selected().id, reportsOnly: el('snapshot-mode').value === 'reports', passphrase: passphrase(true) }); }
action('export-package', async () => { const result = await exported(); download(result.blob, 'line-conversation-encrypted.lcw'); status('已下載加密資料包；請保管復原密語並測試還原。'); });
action('restore-file', async () => { const blob = el('package-file').files[0]; if (!blob) throw new Error('請選加密包'); const result = await call('restore', { blob, passphrase: passphrase(), owner: currentOwner }); await refresh(); el('stories').value = result.story.id; await refreshReports(); clearView(); status('解密與完整性驗證通過，已匯入副本。'); });
function clearAccount() {
  epoch++; currentOwner = 'local'; stories = []; reports = []; snapshots = []; el('stories').replaceChildren(); el('reports').replaceChildren(); el('snapshots').replaceChildren(); el('passphrase').value = el('passphrase-again').value = ''; clearView();
  for (const id of ['disconnect', 'revoke', 'drive-source', 'upload-snapshot', 'refresh-snapshots', 'restore-drive']) el(id).disabled = true;
  el('account').textContent = '尚未連接；目前為本機工作區。';
}
action('connect', async () => {
  drive.disconnect(); clearAccount(); const account = await drive.connect(el('client-id').value.trim()); if (!account?.permissionId) { drive.disconnect(); throw new Error('DRIVE_ACCOUNT_ID_MISSING'); }
  currentOwner = account.permissionId; el('account').textContent = `已連接 ${account.displayName || '本人 Google Drive'}；只要求 drive.file。`;
  for (const id of ['disconnect', 'revoke', 'drive-source', 'upload-snapshot', 'refresh-snapshots', 'restore-drive']) el(id).disabled = false;
  el('stories').replaceChildren(); await refresh(); status('請建立／選擇此帳戶的故事，或解密匯入本人 Drive 版本。');
});
action('disconnect', async () => { drive.disconnect(); clearAccount(); el('stories').replaceChildren(); await refresh(); status('已清除記憶體中的 Google token 與密語，切回本機工作區。'); });
action('revoke', async () => { await drive.revoke(); clearAccount(); el('stories').replaceChildren(); await refresh(); status('已要求 Google 撤銷授權並清除本頁憑證。'); });
async function remoteVersions() {
  snapshots = await drive.snapshots();
  el('snapshots').replaceChildren(...snapshots.map(file => { const o = text('option', `v${file.appProperties.revision} · ${file.appProperties.mode} · ${file.modifiedTime || ''} · ${file.id.slice(-6)}`); o.value = file.id; return o; }));
  return snapshots;
}
action('refresh-snapshots', async () => { const files = await remoteVersions(); const groups = new Set(files.map(x => x.appProperties.story)); const conflict = [...groups].some(id => versionTips(files.filter(x => x.appProperties.story === id)).length > 1); status(conflict ? '找到競爭分支，雙方均保留；請選定版本讀取，不會自動覆寫。' : `找到 ${files.length} 個加密版本。`); });
action('upload-snapshot', async () => {
  const story = selected(); if (story.owner !== currentOwner || !drive.account) throw new Error('ACCOUNT_MISMATCH');
  const db = await openDB(); const linkKey = `drive:${currentOwner}:${story.id}`;
  try {
    const link = await get(db, 'settings', linkKey), snapshot = await exported();
    const result = await drive.uploadSnapshot(snapshot, link?.head || '');
    if (!result.conflict) await put(db, 'settings', { id: linkKey, head: result.id });
    await remoteVersions(); status(result.conflict ? '已保存但偵測到競爭分支，未更新本機發布指標；雙方均保留。' : '雲端下載逐位元組核對通過，已保存本人 Drive。');
  } finally { db.close(); }
});
action('restore-drive', async () => {
  const file = snapshots.find(x => x.id === el('snapshots').value); if (!file) throw new Error('請先讀取並選擇 Drive 版本');
  const startEpoch = epoch, result = await call('restore', { blob: await drive.download(file.id), passphrase: passphrase(), expectedStoryId: file.appProperties.story, expectedRevision: Number(file.appProperties.revision), owner: currentOwner });
  if (epoch !== startEpoch) return;
  await refresh(); el('stories').value = result.story.id; await refreshReports(); clearView(); status('已解密讀取所選 Drive 版本；原有本機工作未覆寫。');
});
window.addEventListener('pagehide', () => { drive.disconnect(); el('passphrase').value = el('passphrase-again').value = ''; });
await refresh(); status(PUBLIC_CONFIG.googleClientId ? '本機工作區已準備好。請按 Google 授權連接本人 Drive。' : '本機工作區已準備好。Google 實際授權尚待設定。');
