// No token or passphrase is persisted. This module has no analytics or AI endpoint.
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export class DriveClient {
  constructor(fetcher = (...args) => globalThis.fetch(...args)) { this.fetcher = fetcher; this.token = null; this.expires = 0; this.account = null; }
  async connect(clientId) {
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new Error('GOOGLE_CLIENT_ID_REQUIRED');
    if (!globalThis.google?.accounts?.oauth2) await new Promise((resolve, reject) => {
      const script = document.createElement('script'); script.src = 'https://accounts.google.com/gsi/client'; script.onload = resolve; script.onerror = () => reject(new Error('GOOGLE_LIBRARY_FAILED')); document.head.append(script);
    });
    const response = await new Promise((resolve, reject) => {
      const client = google.accounts.oauth2.initTokenClient({ client_id: clientId, scope: DRIVE_SCOPE, callback: value => value.error ? reject(new Error(value.error)) : resolve(value), error_callback: () => reject(new Error('GOOGLE_AUTH_CANCELLED')) });
      client.requestAccessToken({ prompt: 'select_account' });
    });
    this.token = response.access_token; this.expires = Date.now() + Number(response.expires_in) * 1000;
    try { this.account = (await this.json('/about?fields=user(permissionId,displayName)')).user; return this.account; }
    catch (error) { this.disconnect(); throw error; }
  }
  disconnect() { this.token = null; this.expires = 0; this.account = null; }
  async revoke() { const token = this.token; this.disconnect(); if (token && globalThis.google?.accounts?.oauth2) await new Promise(resolve => google.accounts.oauth2.revoke(token, resolve)); }
  async request(url, init = {}) {
    if (!this.token || Date.now() >= this.expires - 10000) { this.disconnect(); throw new Error('DRIVE_RECONNECT_REQUIRED'); }
    const response = await this.fetcher(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${this.token}` } });
    if (response.status === 401) { this.disconnect(); throw new Error('DRIVE_RECONNECT_REQUIRED'); }
    if (!response.ok && response.status !== 308) throw new Error(`DRIVE_HTTP_${response.status}`);
    return response;
  }
  async json(path, init) { return (await this.request('https://www.googleapis.com/drive/v3' + path, init)).json(); }
  async list(query, fields = 'id,name,mimeType,size,appProperties,modifiedTime') {
    const files = []; let token = '';
    do { const p = new URLSearchParams({ q: query + ' and trashed = false', pageSize: '100', fields: `nextPageToken,files(${fields})` }); if (token) p.set('pageToken', token);
      const result = await this.json('/files?' + p); files.push(...(result.files || [])); token = result.nextPageToken || '';
    } while (token);
    return files;
  }
  async snapshots() { return this.list("appProperties has { key='lcw' and value='snapshot-v1' }"); }
  async sourceFiles() { return this.list("mimeType != 'application/vnd.google-apps.folder'"); }
  async download(id) { if (!/^[\w-]+$/.test(id)) throw new Error('INVALID_DRIVE_ID'); return (await this.request(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`)).blob(); }
  async folder() {
    const folders = await this.list("mimeType = 'application/vnd.google-apps.folder' and appProperties has { key='lcw' and value='folder-v1' }");
    if (folders.length) return folders[0].id;
    return (await this.json('/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'LINE Conversation Web', mimeType: 'application/vnd.google-apps.folder', appProperties: { lcw: 'folder-v1' } }) })).id;
  }
  async uploadSnapshot(snapshot, expectedParent = '') {
    const before = await this.snapshots(), relevant = before.filter(x => x.appProperties.story === snapshot.storyId), tips = versionTips(relevant);
    if (relevant.length && !tips.length || tips.length > 1 || (tips[0]?.id || '') !== expectedParent) throw new Error('REMOTE_VERSION_CHANGED');
    const folder = await this.folder();
    const metadata = { name: `lcw-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`, parents: [folder], mimeType: 'application/octet-stream', appProperties: { lcw: 'snapshot-v1', story: snapshot.storyId, revision: String(snapshot.revision), mode: snapshot.mode, parent: expectedParent } };
    const start = await this.request('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,appProperties', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': 'application/octet-stream', 'X-Upload-Content-Length': String(snapshot.blob.size) }, body: JSON.stringify(metadata) });
    const location = start.headers.get('Location');
    if (!location || new URL(location).origin !== 'https://www.googleapis.com') throw new Error('INVALID_UPLOAD_SESSION');
    let uploaded;
    for (let at = 0; at < snapshot.blob.size; at += 8 * 1024 * 1024) {
      const end = Math.min(snapshot.blob.size, at + 8 * 1024 * 1024);
      const response = await this.request(location, { method: 'PUT', headers: { 'Content-Range': `bytes ${at}-${end - 1}/${snapshot.blob.size}` }, body: snapshot.blob.slice(at, end) });
      if (response.status !== 308) uploaded = await response.json();
    }
    if (!uploaded?.id) throw new Error('UPLOAD_INCOMPLETE');
    const checked = await this.download(uploaded.id);
    // Byte-for-byte verification uses chunk comparisons without loading the entire snapshot.
    if (checked.size !== snapshot.blob.size) throw new Error('UPLOAD_VERIFICATION_FAILED');
    for (let at = 0; at < checked.size; at += 1024 * 1024) {
      const a = new Uint8Array(await checked.slice(at, at + 1024 * 1024).arrayBuffer()), b = new Uint8Array(await snapshot.blob.slice(at, at + 1024 * 1024).arrayBuffer());
      if (a.some((v, i) => v !== b[i])) throw new Error('UPLOAD_VERIFICATION_FAILED');
    }
    const after = versionTips((await this.snapshots()).filter(x => x.appProperties.story === snapshot.storyId));
    return { id: uploaded.id, verified: true, conflict: after.length > 1, tips: after.map(x => x.id) };
  }
}
export function versionTips(files) {
  const parents = new Set(files.map(x => x.appProperties?.parent).filter(Boolean));
  return files.filter(x => !parents.has(x.id));
}

// Picker grants per-file access. Listing drive.file files alone does not grant arbitrary Drive access.
export async function pickDriveFile(clientId, token, developerKey) {
  if (!developerKey || typeof developerKey !== 'string') throw new Error('PICKER_PUBLIC_API_KEY_REQUIRED');
  if (!globalThis.gapi?.load) await new Promise((resolve, reject) => { const script = document.createElement('script'); script.src = 'https://apis.google.com/js/api.js'; script.onload = resolve; script.onerror = () => reject(new Error('PICKER_LOAD_FAILED')); document.head.append(script); });
  await new Promise(resolve => gapi.load('picker', resolve));
  const appId = clientId.split('-')[0];
  return new Promise((resolve, reject) => {
    const view = new google.picker.DocsView().setMode(google.picker.DocsViewMode.LIST).setIncludeFolders(true).setSelectFolderEnabled(false).setMimeTypes('text/plain,application/octet-stream');
    new google.picker.PickerBuilder().setDeveloperKey(developerKey).setOAuthToken(token).setAppId(appId).setOrigin(location.origin).addView(view).setCallback(data => {
      if (data.action === google.picker.Action.PICKED) resolve(data.docs[0]);
      if (data.action === google.picker.Action.CANCEL) reject(new Error('PICKER_CANCELLED'));
    }).build().setVisible(true);
  });
}
