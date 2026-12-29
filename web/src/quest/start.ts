import { api, ApiError, errText, keepToken } from '../net/api';
import { env } from '../env';
import { store } from '../store';
import { h } from '../util';
import type { Viewer } from '../viewer/viewer';
import { Workshop } from './workshop';
import './start.css';

export async function setup(viewer: Viewer, topbar: HTMLElement) {
  const enter = h('button', { class: 'quest-primary', disabled: true }, 'Enter workshop');
  const status = h('div', { role: 'status' }, 'Checking hand tracking…');
  const summary = h('summary', null, 'Omarchy voice  ·  optional');
  const pairing = h('details', null, summary);
  const close = h('button', null, 'Back to Forge');
  const dialog = h('dialog', { class: 'quest-setup' },
    h('small', null, 'F O R G E   /   QUEST 3'),
    h('h1', null, 'Hand workshop'),
    h('p', null, 'Pick a model up as you would a real one: with your whole hand, between thumb and finger, or point at it and pinch. Turn it with your wrist, take it with both hands to resize. Throw it away to remove it from the Playground.'),
    h('p', null, 'Open your left palm towards your face for the menu, and touch it with your right hand. Its pin, at the top left, keeps it in place. Size the work surface by its amber corners, set its height, and pinch Lock.'),
    pairing, status, h('footer', null, enter, close));
  const launch = h('button', { class: 'btn quest-launch', onclick: () => dialog.showModal() }, 'QUEST 3');
  document.body.append(dialog);
  if (env.playground || env.kiosk) {
    launch.classList.add('quest-floating');
    document.body.append(launch);
  } else topbar.querySelector('.status')!.prepend(launch);
  close.onclick = () => dialog.close();
  if (env.params.get('quest') === '1') dialog.showModal();
  if (!isSecureContext || !navigator.xr) {
    status.textContent = !isSecureContext ? 'Open Forge over trusted HTTPS to use WebXR.' : 'Open this page in Quest Browser with hand tracking enabled.';
    return;
  }

  let paired = false;
  const voiceInfo = h('p');
  const field = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: '6-digit code' });
  const pair = h('button', null, 'Pair');
  const entry = h('div', { class: 'quest-pair' }, field, pair);
  const again = h('button', null, 'Pair again');
  pairing.append(h('p', null, 'In the workshop, say her name to call Omarchy. The headset listens for it by itself and sends nothing until then. During a call she receives microphone audio and part details, and can look at the virtual scene, never at your room. End the call or exit XR to disconnect.'),
    voiceInfo, entry, again);
  const show = () => {
    summary.textContent = paired ? 'Omarchy voice  ·  paired ✓' : 'Omarchy voice  ·  optional';
    entry.hidden = paired;
    again.hidden = !paired;
  };
  again.onclick = () => { entry.hidden = false; again.hidden = true; voiceInfo.textContent = 'Type a new 6-digit code from your desktop.'; };
  show();
  pair.onclick = async () => {
    pair.disabled = true;
    try {
      const raw = field.value.trim();
      field.value = '';
      if (/^[\d\s]+$/.test(raw)) {
        const { token } = await api.post<{ token: string }>('/api/quest/join', { code: raw.replace(/\s/g, '') });
        keepToken(token);
        location.reload();      // everything reconnects with the token
        return;
      }
      const token = raw.includes('?') ? new URL(raw).searchParams.get('token') : raw;
      if (!token || !/^[a-zA-Z0-9_-]{12,128}$/.test(token)) throw new Error('Type the 6-digit code from your desktop');
      await api.post('/api/quest/pair', { token });
      voiceInfo.textContent = 'Paired. Say her name in the workshop.';
      paired = true;
      show();
    } catch (e) { voiceInfo.textContent = errText(e); }
    finally { pair.disabled = false; }
  };
  void api.get<{ enabled: boolean; paired: boolean }>('/api/quest/voice').then(result => {
    paired = result.enabled && result.paired;
    voiceInfo.textContent = paired ? 'No code needed. In the workshop say her name, or choose Scenes, then Omarchy.' : result.enabled ? 'Type the 6-digit code from your desktop.'
      : 'Enable Forge authentication and configure the Omarchy phone bridge first.';
    show();
    pairing.open = result.enabled && !paired;
  }).catch(e => {
    const locked = e instanceof ApiError && e.status === 401;
    voiceInfo.textContent = locked ? 'This headset is new to Forge. Type the 6-digit code from your desktop.' : 'Omarchy unavailable. Check Forge authentication.';
    pairing.open = locked;
  });

  const supported = (mode: XRSessionMode) => navigator.xr!.isSessionSupported(mode).catch(() => false);
  const mode = await supported('immersive-ar') ? 'immersive-ar' : await supported('immersive-vr') ? 'immersive-vr' : null;
  if (!mode) { status.textContent = 'Immersive WebXR unavailable. Open in Quest Browser.'; return; }
  status.textContent = (mode === 'immersive-ar' ? 'Passthrough' : 'VR') + '  ·  Preview edits stay in this session.';
  enter.disabled = false;
  enter.onclick = async () => {
    enter.disabled = true;
    const renderer = viewer.renderer;
    let session: XRSession | undefined;
    let workshop: Workshop | undefined;
    const finish = () => {
      renderer.xr.setAnimationLoop(null);
      renderer.xr.enabled = false;
      workshop?.dispose();
      workshop = undefined;
      viewer.resize();
      enter.disabled = false;
    };
    try {
      session = await navigator.xr!.requestSession(mode, { requiredFeatures: ['hand-tracking'],
        optionalFeatures: ['local-floor', 'bounded-floor', 'plane-detection'] });
      renderer.xr.enabled = true;
      renderer.xr.setReferenceSpaceType('local');
      renderer.xr.setFoveation(1);
      await renderer.xr.setSession(session);
      const rates = session.supportedFrameRates;
      if (rates?.includes(90)) void session.updateTargetFrameRate?.(90).catch(() => {});
      session.addEventListener('end', finish, { once: true });
      workshop = new Workshop(renderer, () => void session?.end(), paired);
      (window as unknown as { __quest?: Workshop }).__quest = workshop;
      renderer.xr.setAnimationLoop((now, frame) => workshop?.frame(now, frame));
      dialog.close();
      const stage = viewer.mode === 'live' ? 'Live' : viewer.mode === 'toolpath' ? 'Sliced'
        : env.playground || (!env.params.has('model') && (store.playground.value?.model_id || store.playground.value?.refs.length))
          ? 'Playground' : 'Model';
      void workshop.open(stage, env.params.get('model') || viewer.model?.info.id, viewer.toolpath?.meta.id)
        .catch(e => workshop?.tell(errText(e)));
    } catch (e) {
      if (session) await session.end().catch(() => {});
      finish();
      status.textContent = 'Check hand tracking and spatial permissions. ' + errText(e);
    }
  };
}
