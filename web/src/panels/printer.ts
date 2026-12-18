// Printer status (state, temps with live sparklines, fan/speed/flow, position) and manual control
// (temperature presets, jog/home pad, fan/speed/flow sliders, connect, emergency stop).
import { api, errText } from '../net/api';
import { pushTemps, store } from '../store';
import { armConfirm, fmtNum, h } from '../util';
import { btn, Meter, panel, Spark, type PanelRefs } from '../hud/widgets';
import { STATE_CLASS } from '../hud/hud';

type Notify = (l: 'info' | 'warn' | 'error', t: string) => void;

export function buildPrinter(notify: Notify): PanelRefs {
  const p = panel('printer', '04', 'PRINTER', 'printer');
  const stateEl = h('div', { class: 'pstate' }, h('i'), h('b', null, '--'), h('span', null, ''));
  const msg = h('div', { class: 'pmsg' });
  const tempRow = (label: string, color: string) => {
    const actual = h('b', { class: 'tact' }, '--');
    const target = h('span', { class: 'ttgt' }, '/ --');
    const spark = new Spark(color, 132, 30);
    const el = h('div', { class: 'temp' }, h('div', { class: 'tlbl' }, h('span', null, label), h('div', null, actual, target)), spark.el);
    return { el, actual, target, spark };
  };
  const hot = tempRow('HOTEND', '#46d9ff');
  const bed = tempRow('BED', '#ff9d3c');
  const fan = new Meter('FAN'), speed = new Meter('SPEED', 200), flow = new Meter('FLOW', 200);
  const pos = h('div', { class: 'pos' });

  const call = async (path: string, body: unknown, label: string) => {
    try {
      await api.post(path, body);
    } catch (e) {
      notify('error', `${label}: ${errText(e)}`);
    }
  };

  // manual control
  const hotIn = h('input', { class: 'inp', type: 'number', placeholder: '°C', style: { width: '4.6em' } });
  const bedIn = h('input', { class: 'inp', type: 'number', placeholder: '°C', style: { width: '4.6em' } });
  const preset = (label: string, ht: number, bt: number) => btn(label, () => void call('/api/printer/temperature', { hotend: ht, bed: bt }, 'Temperature'), 'small ghost');
  let step = 1;
  const stepBtns = [0.1, 1, 10].map((s) => {
    const b = btn(`${s}`, () => { step = s; for (const x of stepBtns) x.classList.toggle('on', x === b); }, 'small seg');
    if (s === 1) b.classList.add('on');
    return b;
  });
  const jog = (axis: 'x' | 'y' | 'z', dir: number) => () => void call('/api/printer/jog', { [axis]: dir * step }, 'Jog');
  const slider = (label: string, path: string, min: number, max: number, val: number) => {
    const out = h('b', null, `${val}%`);
    const s = h('input', { class: 'slider', type: 'range', min: String(min), max: String(max), step: '5', value: String(val) });
    s.addEventListener('input', () => { out.textContent = `${s.value}%`; });
    s.addEventListener('change', () => void call(path, { percent: Number(s.value) }, label));
    return { el: h('label', { class: 'sl' }, h('span', null, label), s, out), s, out };
  };
  const fanS = slider('FAN', '/api/printer/fan', 0, 100, 0);
  const speedS = slider('SPEED', '/api/printer/speed', 50, 200, 100);
  const flowS = slider('FLOW', '/api/printer/flow', 75, 125, 100);
  const connectBtn = btn('CONNECT', () => {
    const pr = store.printer.value;
    void call(pr?.connected ? '/api/printer/disconnect' : '/api/printer/connect', {}, 'Connection');
  }, 'small ghost');
  const estop = btn('⚠ E-STOP', () => {}, 'small danger');
  armConfirm(estop, 'CONFIRM M112', () => void call('/api/printer/emergency_stop', {}, 'Emergency stop'));
  const pad = h('div', { class: 'jog' },
    h('i'), btn('Y+', jog('y', 1), 'jb'), h('i'), btn('Z+', jog('z', 1), 'jb z'),
    btn('X−', jog('x', -1), 'jb'), btn('⌂', () => void call('/api/printer/home', { axes: 'XYZ' }, 'Home'), 'jb home'), btn('X+', jog('x', 1), 'jb'), h('i'),
    h('i'), btn('Y−', jog('y', -1), 'jb'), h('i'), btn('Z−', jog('z', -1), 'jb z'),
  );
  const manual = h('details', { class: 'sect manual' },
    h('summary', null, 'MANUAL CONTROL'),
    h('div', { class: 'trow' }, h('span', { class: 'tl' }, 'PRESET'), h('div', { class: 'tc' }, preset('PLA', 205, 60), preset('PETG', 235, 80), preset('OFF', 0, 0))),
    h('div', { class: 'trow' }, h('span', { class: 'tl' }, 'SET'), h('div', { class: 'tc' },
      h('span', { class: 'u' }, 'NOZ'), hotIn, h('span', { class: 'u' }, 'BED'), bedIn,
      btn('SET', () => {
        const body: Record<string, number> = {};
        if (hotIn.value) body.hotend = Number(hotIn.value);
        if (bedIn.value) body.bed = Number(bedIn.value);
        if (Object.keys(body).length) void call('/api/printer/temperature', body, 'Temperature');
      }, 'small'))),
    h('div', { class: 'jog-wrap' }, pad, h('div', { class: 'steps' }, h('span', null, 'STEP mm'), ...stepBtns,
      btn('HOME XY', () => void call('/api/printer/home', { axes: 'XY' }, 'Home'), 'small ghost'))),
    fanS.el, speedS.el, flowS.el,
    h('div', { class: 'trow' }, h('span', { class: 'tl' }, 'Z OFFSET'),
      ...[-0.05, -0.01, 0.01, 0.05].map(z => btn((z > 0 ? '+' : '') + z + ' mm',
        () => void call('/api/printer/babystep', { z_mm: z }, 'Z offset'), 'small ghost'))),
    h('div', { class: 'trow end' }, connectBtn, estop),
  );

  const lines = h('textarea', { class: 'inp wide', rows: 3, placeholder: 'One G-code command per line' });
  const reply = h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } });
  const send = btn('SEND G-CODE', () => {}, 'small danger');
  armConfirm(send, 'CONFIRM SEND', async () => {
    const commands = lines.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!commands.length) return;
    send.disabled = true;
    try {
      const result = await api.post<{ results: unknown }>('/api/printer/gcode', { lines: commands });
      reply.textContent = JSON.stringify(result.results, null, 2);
    } catch (e) { reply.textContent = errText(e); }
    finally { send.disabled = false; }
  });
  manual.append(h('details', { class: 'sect' }, h('summary', null, 'G-CODE CONSOLE'), lines, send, reply));
  p.body.append(stateEl, msg, hot.el, bed.el, h('div', { class: 'meters' }, fan.el, speed.el, flow.el), pos, manual);

  store.printer.on((pr) => {
    if (!pr) return;
    pushTemps(pr);
    const cls = STATE_CLASS[pr.state] || '';
    stateEl.className = `pstate ${cls}`;
    stateEl.querySelector('b')!.textContent = pr.state.toUpperCase();
    stateEl.querySelector('span')!.textContent = `${pr.backend?.toUpperCase() || ''}${pr.connected ? '' : ' · DISCONNECTED'}`;
    p.status.textContent = pr.bed ? `${pr.bed.x}×${pr.bed.y}×${pr.bed.z}` : '';
    msg.textContent = pr.message || '';
    const ht = pr.temps?.hotend, bt = pr.temps?.bed;
    hot.actual.textContent = `${fmtNum(ht?.actual, 1)}°`;
    hot.target.textContent = `/ ${ht?.target ? `${Math.round(ht.target)}°` : 'OFF'}`;
    bed.actual.textContent = `${fmtNum(bt?.actual, 1)}°`;
    bed.target.textContent = `/ ${bt?.target ? `${Math.round(bt.target)}°` : 'OFF'}`;
    const t = store.temps;
    hot.spark.draw(t.hotend, t.hotendTarget);
    bed.spark.draw(t.bed, t.bedTarget);
    fan.set(pr.fan_percent);
    speed.set(pr.speed_percent);
    flow.set(pr.flow_percent);
    const ps = pr.position;
    pos.textContent = ps ? `X ${fmtNum(ps.x, 2)}  Y ${fmtNum(ps.y, 2)}  Z ${fmtNum(ps.z, 2)}  E ${fmtNum(ps.e, 1)}` : 'POSITION --';
    connectBtn.textContent = pr.connected ? 'DISCONNECT' : 'CONNECT';
    if (document.activeElement !== fanS.s) { fanS.s.value = String(pr.fan_percent ?? 0); fanS.out.textContent = `${Math.round(pr.fan_percent ?? 0)}%`; }
    if (document.activeElement !== speedS.s) { speedS.s.value = String(pr.speed_percent ?? 100); speedS.out.textContent = `${Math.round(pr.speed_percent ?? 100)}%`; }
    if (document.activeElement !== flowS.s) { flowS.s.value = String(pr.flow_percent ?? 100); flowS.out.textContent = `${Math.round(pr.flow_percent ?? 100)}%`; }
    const printing = ['printing', 'pausing', 'paused', 'heating', 'cancelling'].includes(pr.state) && !!pr.job;
    pad.classList.toggle('locked', printing);
  });
  return p;
}
