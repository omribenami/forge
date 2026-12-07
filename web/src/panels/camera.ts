// Camera panel: MJPEG stream (only while visible, so hidden tabs don't hold a connection) + the
// vision watchdog's last verdict badge (ok/warning/failure, confidence, summary).
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { VisionCheck } from '../types';
import { add, ago, clear, h } from '../util';
import { btn, panel, type PanelRefs } from '../hud/widgets';
import type { Shell } from '../hud/shell';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

export function buildCamera(shell: Shell, notify: Notify): PanelRefs {
  const p = panel('camera', '06', 'CAMERA', 'camera');
  const img = h('img', { class: 'cam-img', alt: '' });
  const nosig = h('div', { class: 'nosig' }, h('b', null, 'NO SIGNAL'), h('span', null, 'camera offline'));
  const stamp = h('span', { class: 'stamp' });
  const view = h('div', { class: 'cam-view' }, img, nosig, h('i', { class: 'scan' }), h('span', { class: 'rec' }, '● LIVE'), stamp,
    h('i', { class: 'c tl' }), h('i', { class: 'c tr' }), h('i', { class: 'c bl' }), h('i', { class: 'c br' }));
  const badge = h('div', { class: 'verdict unknown' });
  const check = btn('CHECK NOW', async () => {
    check.classList.add('busy');
    try {
      const c = await api.post<VisionCheck>('/api/vision/check');
      if (c && c.id) store.lastCheck.set(c);
    } catch (e) {
      notify('error', `Vision check: ${errText(e)}`);
    } finally {
      check.classList.remove('busy');
    }
  }, 'small ghost');
  p.actions.append(check);
  p.body.append(view, badge);

  let camId = '';
  let streaming = '';
  const want = () => shell.isVisible('camera') && !document.hidden && !!camId;
  const sync = () => {
    const url = want() ? authUrl(`/api/vision/cameras/${encodeURIComponent(camId)}/stream`) : '';
    if (url === streaming) return;
    streaming = url;
    if (url) img.src = url;
    else img.removeAttribute('src');
    view.classList.toggle('off', !url);
  };
  img.addEventListener('load', () => view.classList.add('ok'));
  img.addEventListener('error', () => { view.classList.remove('ok'); if (streaming) setTimeout(() => { streaming = ''; sync(); }, 5000); });
  document.addEventListener('visibilitychange', sync);
  shell.onVisibility(sync);

  const resolveCam = async () => {
    const v = store.vision.value;
    if (v?.camera_id) camId = v.camera_id;
    else {
      try {
        const cams = await api.get<{ id: string; name?: string }[]>('/api/vision/cameras');
        camId = cams?.[0]?.id || '';
        if (cams?.[0]) p.status.textContent = (cams[0].name || cams[0].id).toUpperCase();
      } catch { camId = ''; }
    }
    if (camId && !p.status.textContent) p.status.textContent = camId.toUpperCase();
    sync();
  };
  store.vision.on((v) => {
    if (v?.last) store.lastCheck.set(v.last);
    void resolveCam();
  });
  store.link.on((s) => { if (s === 'online' && !camId) void resolveCam(); });

  store.lastCheck.on((c) => {
    clear(badge);
    const verdict = c?.verdict || 'unknown';
    badge.className = `verdict ${verdict}`;
    add(badge,
      h('div', { class: 'vb' }, h('i'), h('b', null, verdict === 'ok' ? 'NOMINAL' : verdict.toUpperCase()),
        h('span', { class: 'conf' }, c ? `${Math.round((c.confidence || 0) * 100)}%` : '--'),
        h('small', null, c ? ago(c.at) : 'NO CHECK YET')),
      h('p', null, c?.summary || 'The vision watchdog checks the print periodically while a job runs.'),
      c?.issues?.length ? h('ul', null, ...c.issues.map((i) => h('li', null, h('b', null, i.kind.replace(/_/g, ' ').toUpperCase()), ` ${i.text}`))) : null,
    );
  });
  setInterval(() => {
    const d = new Date();
    stamp.textContent = d.toISOString().replace('T', ' ').slice(0, 19);
  }, 1000);
  return p;
}
