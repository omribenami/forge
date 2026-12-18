// Camera panel: MJPEG stream (only while visible, so hidden tabs don't hold a connection) + the
// vision watchdog's last verdict badge (ok/warning/failure, confidence, summary).
import { api, authUrl, errText } from '../net/api';
import { store } from '../store';
import type { VisionCheck, VisionStatus } from '../types';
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
  const settings = h('form');
  const history = h('div');
  const options = h('details', { class: 'sect' }, h('summary', null, 'WATCHDOG SETTINGS'), settings);
  const checks = h('details', { class: 'sect' }, h('summary', null, 'RECENT CHECKS'), history);
  p.body.append(options, checks);
  const snapshot = h('a', { target: '_blank', rel: 'noopener' }, 'SNAPSHOT');
  p.actions.append(snapshot);
  options.ontoggle = async () => {
    if (!options.open) return;
    settings.textContent = 'Loading…';
    try {
      const [v, cams] = await Promise.all([api.get<VisionStatus>('/api/vision/status'),
        api.get<{ id: string; name: string }[]>('/api/vision/cameras')]);
      const camera = h('select', { class: 'inp wide', 'aria-label': 'Watchdog camera' },
        ...cams.map(c => h('option', { value: c.id, selected: c.id === v.camera_id }, c.name || c.id)));
      const enabled = h('input', { type: 'checkbox', checked: v.enabled });
      const timelapse = h('input', { type: 'checkbox', checked: v.timelapse });
      settings.replaceChildren(camera, h('label', { class: 'trow' }, enabled, 'Monitor prints'),
        h('label', { class: 'trow' }, timelapse, 'Record timelapse'));
      const fields = [
        ['interval_s', 'Interval (seconds)', 10, 3600, 1],
        ['first_check_after_layers', 'First check after layers', 0, 100000, 1],
        ['warn_threshold', 'Warning threshold', 0, 1, 0.01],
        ['pause_threshold', 'Pause threshold', 0, 1, 0.01],
      ] as const;
      const inputs = fields.map(([key, label, min, max, step]) => {
        const input = h('input', { class: 'inp', type: 'number', min, max, step,
          required: true, value: String(v[key]), style: { width: '6em' } });
        settings.append(h('label', { class: 'trow' }, label, input));
        return [key, input] as const;
      });
      const save = h('button', { class: 'btn primary small', type: 'submit' }, 'SAVE SETTINGS');
      settings.append(save);
      settings.onsubmit = async e => {
        e.preventDefault();
        save.disabled = true;
        try {
          store.vision.set(await api.put<VisionStatus>('/api/vision/settings', {
            enabled: enabled.checked, timelapse: timelapse.checked, camera_id: camera.value || undefined,
            ...Object.fromEntries(inputs.map(([key, input]) => [key, input.valueAsNumber])),
          }));
          notify('info', 'Watchdog settings saved');
        } catch (error) { notify('error', errText(error)); }
        finally { save.disabled = false; }
      };
    } catch (e) { settings.textContent = errText(e); }
  };
  checks.ontoggle = async () => {
    if (!checks.open) return;
    try {
      const recent = await api.get<VisionCheck[]>('/api/vision/checks?limit=20');
      history.textContent = recent.length ? '' : 'No checks yet';
      for (const c of recent) history.append(h('p', null,
        h('a', { href: authUrl(c.snapshot_url), target: '_blank', rel: 'noopener' }, ago(c.at) + ' · ' + c.verdict),
        ' ' + c.summary));
    } catch (e) { history.textContent = errText(e); }
  };
  let streaming = '';
  const want = () => shell.isVisible('camera') && !document.hidden && !!camId;
  const sync = () => {
    snapshot.hidden = !camId;
    snapshot.href = authUrl('/api/vision/cameras/' + encodeURIComponent(camId) + '/snapshot.jpg');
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
    if (camId) p.status.textContent = camId.toUpperCase();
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
