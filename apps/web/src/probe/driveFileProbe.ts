/**
 * Dev-server-only probe (apps/web/probe/drive-file.html, docs/drive-file-probe.md): can two Google accounts
 * share one project folder through THIS app with only the `drive.file` scope?
 *
 * Never imported by the app and not a build input, so it is never deployed. Talks to Drive v3 over fetch
 * with a GIS token (scope drive.file only). The copied report holds no token and no e-mail address: the
 * account is named by its role (owner / member).
 */

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
const API_KEY = import.meta.env.VITE_GOOGLE_API_KEY as string | undefined;
const APP_ID = import.meta.env.VITE_GOOGLE_APP_ID as string | undefined;
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';

// The GIS / Picker globals are loaded at runtime from Google; typed loosely on purpose (probe only).
declare const google: any;
declare const gapi: any;

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const log = $('log');
const report: unknown[] = [];
let token = '';

/** The chosen role, or '?' before one is chosen (sign-in refuses then; the radios lock after sign-in). */
function role(): 'owner' | 'member' | '?' {
  const v = document.querySelector<HTMLInputElement>(
    'input[name=role]:checked',
  )?.value;
  return v === 'owner' || v === 'member' ? v : '?';
}

function out(step: string, ok: boolean, detail: unknown = '') {
  const entry = {
    at: new Date().toISOString(),
    role: role(),
    step,
    ok,
    detail,
  };
  report.push(entry);
  const line = document.createElement('div');
  line.className = ok ? 'ok' : 'ng';
  line.textContent = `${ok ? 'OK ' : 'NG '} [${entry.role}] ${step} ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  log.append(line);
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`could not load ${src}`));
    document.head.append(s);
  });
}

interface Res {
  status: number;
  body: any;
}

async function drive(
  path: string,
  init: RequestInit = {},
  base = DRIVE,
): Promise<Res> {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* media or empty */
  }
  return { status: res.status, body };
}

const errorOf = (r: Res) =>
  `${r.status} ${r.body?.error?.errors?.[0]?.reason ?? r.body?.error?.message ?? ''}`.trim();

async function createFolder(name: string, parent?: string) {
  const r = await drive('/files?fields=id,name&supportsAllDrives=true', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: FOLDER,
      ...(parent ? { parents: [parent] } : {}),
    }),
  });
  return r;
}

async function createFile(name: string, parent: string, content: string) {
  const boundary = 'probe' + Math.random().toString(36).slice(2);
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ name, parents: [parent] }) +
    `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n--${boundary}--`;
  return drive(
    '/files?uploadType=multipart&fields=id,name&supportsAllDrives=true',
    {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    },
    UPLOAD,
  );
}

async function children(folderId: string) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  return drive(
    `/files?q=${q}&fields=files(id,name,mimeType)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true`,
  );
}

/** Finds a child folder by name (only among the children this token can see). */
async function childFolder(parent: string, name: string) {
  const r = await children(parent);
  if (r.status !== 200) return undefined;
  return (r.body.files as any[]).find(
    (f) => f.name === name && f.mimeType === FOLDER,
  )?.id as string | undefined;
}

// --- 1. sign-in ---------------------------------------------------------------

async function signIn() {
  if (!CLIENT_ID) return out('signin', false, 'VITE_GOOGLE_CLIENT_ID がない');
  if (role() === '?') return out('signin', false, '先に役割を選んでください');
  if (!('google' in window) || !google.accounts?.oauth2)
    await loadScript('https://accounts.google.com/gsi/client');
  const client = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: SCOPE,
    prompt: 'select_account',
    callback: async (r: any) => {
      if (r.error) return out('signin', false, r.error);
      token = r.access_token;
      for (const radio of document.querySelectorAll<HTMLInputElement>(
        'input[name=role]',
      ))
        radio.disabled = true;
      const granted = google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE);
      const about = await drive('/about?fields=user(emailAddress)');
      $('who').textContent =
        `ログイン中: ${about.body?.user?.emailAddress ?? '?'}`;
      out('signin', granted, { scope: r.scope });
    },
  });
  client.requestAccessToken();
}

// --- 2. owner -------------------------------------------------------------------

async function createProbeFolder() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const root = await createFolder(`band-sheets-probe-${stamp}`);
  if (root.status !== 200) return out('create root', false, errorOf(root));
  const changes = await createFolder('changes', root.body.id);
  const mine = await createFolder(role(), changes.body.id);
  const file = await createFile(
    '000001.bin',
    mine.body.id,
    `${role()} change 1`,
  );
  $<HTMLInputElement>('folder').value = root.body.id;
  $<HTMLInputElement>('file').value = file.body.id;
  out('create', file.status === 200, {
    folderId: root.body.id,
    fileId: file.body.id,
    url: `https://drive.google.com/drive/folders/${root.body.id}`,
  });
}

async function writeNext(folderId: string, step: string) {
  let changes = await childFolder(folderId, 'changes');
  if (!changes) {
    const c = await createFolder('changes', folderId);
    if (c.status !== 200)
      return out(`${step}: create changes/`, false, errorOf(c));
    changes = c.body.id as string;
  }
  let mine = await childFolder(changes, role());
  if (!mine) {
    const c = await createFolder(role(), changes);
    if (c.status !== 200)
      return out(`${step}: create changes/${role()}/`, false, errorOf(c));
    mine = c.body.id as string;
  }
  const existing = await children(mine);
  const n = existing.status === 200 ? existing.body.files.length + 1 : 1;
  const name = `${String(n).padStart(6, '0')}.bin`;
  const f = await createFile(name, mine, `${role()} change ${n}`);
  out(
    `${step}: write changes/${role()}/${name}`,
    f.status === 200,
    f.status === 200 ? '' : errorOf(f),
  );
}

/** Round 2: the writer replaces its OWN file's content in place (same file id). */
async function rewrite(fileId: string) {
  if (!fileId) return out('rewrite', false, 'ファイル ID が空');
  const content = `${role()} change 1, rewritten ${new Date().toISOString()}`;
  const r = await drive(
    `/files/${fileId}?uploadType=media&fields=id,name&supportsAllDrives=true`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: content,
    },
    UPLOAD,
  );
  out('rewrite', r.status === 200, r.status === 200 ? content : errorOf(r));
}

/** Round 2: reads one file by id, without listing its folder. */
async function readFile(fileId: string, label: string) {
  if (!fileId) return out(label, false, 'ファイル ID が空');
  const meta = await drive(
    `/files/${fileId}?fields=name,capabilities(canEdit)&supportsAllDrives=true`,
  );
  out(
    `${label}: get file`,
    meta.status === 200,
    meta.status === 200
      ? { name: meta.body.name, capabilities: meta.body.capabilities }
      : errorOf(meta),
  );
  const media = await drive(
    `/files/${fileId}?alt=media&supportsAllDrives=true`,
  );
  out(
    `${label}: read file`,
    media.status === 200,
    media.status === 200 ? String(media.body) : errorOf(media),
  );
}

// --- 3. probe -------------------------------------------------------------------

async function probe(folderId: string, label: string) {
  if (!folderId) return out(label, false, 'フォルダ ID が空');
  const meta = await drive(
    `/files/${folderId}?fields=id,name,capabilities(canAddChildren,canListChildren)&supportsAllDrives=true`,
  );
  out(
    `${label}: get folder`,
    meta.status === 200,
    meta.status === 200
      ? { name: meta.body.name, capabilities: meta.body.capabilities }
      : errorOf(meta),
  );
  // Walk two levels below the folder (changes/<writer>/<files>), reading every file.
  const walk = async (id: string, path: string, depth: number) => {
    const list = await children(id);
    if (list.status !== 200)
      return out(`${label}: list ${path}`, false, errorOf(list));
    const files = list.body.files as any[];
    out(
      `${label}: list ${path}`,
      true,
      files.map((f) => f.name + (f.mimeType === FOLDER ? '/' : '')),
    );
    for (const f of files) {
      if (f.mimeType === FOLDER) {
        if (depth < 2) await walk(f.id, `${path}${f.name}/`, depth + 1);
      } else {
        const media = await drive(
          `/files/${f.id}?alt=media&supportsAllDrives=true`,
        );
        out(
          `${label}: read ${path}${f.name}`,
          media.status === 200,
          media.status === 200 ? String(media.body) : errorOf(media),
        );
      }
    }
  };
  await walk(folderId, '/', 0);
}

async function picker(folders: boolean, fileIds = ''): Promise<any[]> {
  if (!API_KEY || !APP_ID) {
    out('picker', false, 'VITE_GOOGLE_API_KEY / VITE_GOOGLE_APP_ID がない');
    return [];
  }
  if (!('gapi' in window))
    await loadScript('https://apis.google.com/js/api.js');
  await new Promise<void>((resolve) => gapi.load('picker', resolve));
  const P = google.picker;
  const parent = $<HTMLInputElement>('folder').value.trim();
  const views = folders
    ? [
        new P.DocsView(P.ViewId.FOLDERS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(true),
        new P.DocsView(P.ViewId.FOLDERS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(true)
          .setOwnedByMe(false),
      ]
    : fileIds
      ? [new P.DocsView(P.ViewId.DOCS).setFileIds(fileIds)]
      : [
          (() => {
            const v = new P.DocsView(P.ViewId.DOCS).setIncludeFolders(true);
            return parent ? v.setParent(parent) : v;
          })(),
        ];
  return new Promise((resolve) => {
    let b = new P.PickerBuilder()
      .setOAuthToken(token)
      .setDeveloperKey(API_KEY)
      .setAppId(APP_ID)
      .enableFeature(P.Feature.MULTISELECT_ENABLED)
      .enableFeature(P.Feature.SUPPORT_DRIVES)
      .setCallback((data: any) => {
        const action = data[P.Response.ACTION];
        if (action === P.Action.PICKED) resolve(data[P.Response.DOCUMENTS]);
        else if (action === P.Action.CANCEL) resolve([]);
      });
    for (const v of views) b = b.addView(v);
    b.build().setVisible(true);
  });
}

// --- 5. receiving file (#162) ------------------------------------------------------

const MAILBOX = 'mailbox-probe.bin';
const MAILBOX_PROPS = {
  songId: 'mailbox-probe',
  kind: 'mailbox',
  device: 'dprobe',
};

/** The app's own `band-sheets/sync` folder (made by the app, so visible here). */
async function syncFolder(): Promise<string | undefined> {
  const q = encodeURIComponent(
    `name = 'band-sheets' and mimeType = '${FOLDER}' and 'root' in parents and trashed = false`,
  );
  const r = await drive(`/files?q=${q}&fields=files(id)`);
  const app = r.body?.files?.[0]?.id as string | undefined;
  return app ? childFolder(app, 'sync') : undefined;
}

/** Creates the receiving file with appProperties, as the web app would for a linked desktop. */
async function createMailbox() {
  const sync = await syncFolder();
  if (!sync)
    return out('mailbox create', false, 'band-sheets/sync が見つからない');
  const boundary = 'probe' + Math.random().toString(36).slice(2);
  const content = `web 1 ${new Date().toISOString()}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({
      name: MAILBOX,
      parents: [sync],
      appProperties: MAILBOX_PROPS,
    }) +
    `\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n--${boundary}--`;
  const r = await drive(
    '/files?uploadType=multipart&fields=id,name,appProperties,version',
    {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    },
    UPLOAD,
  );
  out(
    'mailbox create',
    r.status === 200,
    r.status === 200 ? r.body : errorOf(r),
  );
  if (r.status === 200) $<HTMLInputElement>('mbfile').value = r.body.id;
}

/** Reads it back: same id? appProperties kept? new content? still found by appProperties? */
async function readMailbox(fileId: string) {
  if (!fileId) return out('mailbox read', false, 'ファイル ID が空');
  const meta = await drive(
    `/files/${fileId}?fields=id,name,appProperties,size,md5Checksum,modifiedTime,version,trashed,parents`,
  );
  out(
    'mailbox meta',
    meta.status === 200,
    meta.status === 200 ? meta.body : errorOf(meta),
  );
  const media = await drive(`/files/${fileId}?alt=media`);
  out(
    'mailbox content',
    media.status === 200,
    media.status === 200 ? String(media.body).slice(0, 200) : errorOf(media),
  );
  const q = encodeURIComponent(
    "appProperties has { key='kind' and value='mailbox' } and trashed = false",
  );
  const found = await drive(
    `/files?q=${q}&fields=files(id,name,appProperties)`,
  );
  out(
    'mailbox found by appProperties',
    found.status === 200 &&
      (found.body.files as any[]).some((f) => f.id === fileId),
    found.status === 200 ? found.body.files : errorOf(found),
  );
  const sync = await syncFolder();
  if (sync) {
    const kids = await children(sync);
    out(
      'files named like it in sync/',
      kids.status === 200,
      kids.status === 200
        ? (kids.body.files as any[])
            .filter((f) => f.name.startsWith('mailbox-probe'))
            .map((f) => ({ id: f.id, name: f.name }))
        : errorOf(kids),
    );
  }
}

// --- wiring -----------------------------------------------------------------------

const guard = (step: string, fn: () => Promise<unknown>) => async () => {
  if (!token && step !== 'signin')
    return out(step, false, '先にログインしてください');
  try {
    await fn();
  } catch (e) {
    out(step, false, e instanceof Error ? e.message : String(e));
  }
};
const folderId = () => $<HTMLInputElement>('folder').value.trim();
const fileId = () => $<HTMLInputElement>('file').value.trim();

$('config').textContent =
  `client id: ${CLIENT_ID ? 'あり' : 'なし'} / API key: ${API_KEY ? 'あり' : 'なし'} / app id: ${APP_ID ? 'あり' : 'なし'}`;
$('signin').onclick = guard('signin', signIn);
$('create').onclick = guard('create', createProbeFolder);
$('addlater').onclick = guard('add later', () =>
  writeNext(folderId(), 'add later'),
);
$('probe').onclick = guard('probe', () => probe(folderId(), 'no picker'));
$('pickfolder').onclick = guard('pick folder', async () => {
  const docs = await picker(true);
  out(
    'pick folder',
    docs.length > 0,
    docs.map((d) => ({ name: d.name, mimeType: d.mimeType })),
  );
  if (docs[0]) {
    $<HTMLInputElement>('folder').value = docs[0].id;
    await probe(docs[0].id, 'after folder pick');
  }
});
$('pickfiles').onclick = guard('pick files', async () => {
  const docs = await picker(false);
  out(
    'pick files',
    docs.length > 0,
    docs.map((d) => d.name),
  );
  if (folderId()) await probe(folderId(), 'after file pick');
});
$('rewrite').onclick = guard('rewrite', () => rewrite(fileId()));
$('pickfile').onclick = guard('pick file', async () => {
  if (!fileId()) return out('pick file', false, 'ファイル ID が空');
  const docs = await picker(false, fileId());
  out(
    'pick file',
    docs.length > 0,
    docs.map((d) => d.name),
  );
  if (docs.length > 0) await readFile(fileId(), 'after file pick');
});
$('reread').onclick = guard('reread', () => readFile(fileId(), 'no picker'));
$('write').onclick = guard('write', () => writeNext(folderId(), 'write'));
$('copy').onclick = async () => {
  await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
  $('copy').textContent = 'コピーしました';
};
$('mbcreate').onclick = guard('mailbox create', createMailbox);
$('mbread').onclick = guard('mailbox read', () =>
  readMailbox($<HTMLInputElement>('mbfile').value.trim()),
);
