import { authUrl, errText } from '../net/api';

export type Request = {
  key: string; action: string; part_id?: string; model_id?: string; gcode_id?: string;
  delta_mm?: number[]; rotation?: number[]; factor?: number; index?: number;
  part?: string; to?: string; side?: string; model?: string; value?: string; question?: string; query?: string; by?: number; yaw?: number;
};

export class Voice {
  private peer?: RTCPeerConnection;
  private socket?: WebSocket;
  private channel?: RTCDataChannel;
  private audio = new Audio();
  private mic?: MediaStream;
  private timer = 0;

  constructor(private host: {
    /** For Forge's own API. */
    command(r: Request): Promise<object>;
    /** For the caller on the line, who gets words back. */
    order(r: Request): Promise<string>;
    /** The call is up. */
    joined(): void;
    message(text: string): void;
  }) {}

  get active() { return !!this.peer; }
  get live() { return this.channel?.readyState === 'open'; }

  /** What the workshop shows, by part. Each replaces the last one of its kind. */
  context(part: 'scene' | 'focus', text: string) {
    if (this.live) this.channel!.send(JSON.stringify({ type: 'omarchy.context', part, text: text.slice(0, 9000) }));
  }

  private async obey({ id, arguments: args }: { id: string; arguments?: Request }) {
    const { channel } = this;
    let ok = true, message: string;
    try { message = await this.host.order({ ...args, key: id } as Request); }
    catch (e) { ok = false; message = errText(e); }
    if (channel?.readyState === 'open') channel.send(JSON.stringify({ type: 'omarchy.tool_result', id, ok, message: message.slice(0, 14000) }));
  }

  async toggle() {
    if (this.active) { this.stop(); return; }
    const peer = this.peer = new RTCPeerConnection({ iceServers: [] });
    const current = () => this.peer === peer;
    const fail = (reason: string) => {
      if (current()) { this.stop(); this.host.message(reason); }
    };
    this.timer = window.setTimeout(() => fail('Call timed out'), 35000);
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      if (!current()) { mic.getTracks().forEach(t => t.stop()); return; }
      this.mic = mic;
      const track = mic.getAudioTracks()[0];
      track.onended = () => fail('Microphone disconnected');
      peer.addTrack(track, mic);
      peer.ontrack = e => {
        if (!current()) return;
        this.audio.srcObject = e.streams[0] || new MediaStream([e.track]);
        void this.audio.play().catch(() => fail('Allow audio in Quest Browser'));
      };
      peer.onconnectionstatechange = () => {
        if (['failed', 'closed', 'disconnected'].includes(peer.connectionState)) fail('Call disconnected');
      };
      const channel = this.channel = peer.createDataChannel('oai-events');
      channel.onclose = () => fail('Call ended');
      channel.onmessage = e => {
        const event = JSON.parse(e.data);
        if (event.type === 'error') fail(event.error?.message || 'Omarchy unavailable');
        else if (event.type === 'omarchy.tool_call') void this.obey(event);
      };
      channel.onopen = () => {
        if (!current()) return;
        clearTimeout(this.timer);
        this.host.joined();
      };
      await peer.setLocalDescription(await peer.createOffer());
      if (peer.iceGatheringState !== 'complete') await new Promise<void>(resolve => {
        peer.onicegatheringstatechange = () => { if (peer.iceGatheringState === 'complete') resolve(); };
        setTimeout(resolve, 3000);
      });
      if (!current()) return;
      const ws = this.socket = new WebSocket(authUrl(location.origin.replace(/^http/, 'ws') + '/api/quest/call'));
      ws.onopen = () => ws.send(peer.localDescription!.sdp);
      ws.onclose = () => fail('Check pairing and Omarchy setup');
      ws.onmessage = async event => {
        if (!current()) return;
        const request = JSON.parse(event.data);
        if (request.error) { fail(request.error); return; }
        if (request.sdp) {
          try { await peer.setRemoteDescription({ type: 'answer', sdp: request.sdp }); }
          catch { fail('Invalid voice answer'); }
          return;
        }
        if (!this.live) { ws.send(JSON.stringify({ key: request.key, error: 'Call still connecting' })); return; }
        let result;
        try { result = await this.host.command(request); }
        catch (e) { result = { error: errText(e) }; }
        if (current() && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ key: request.key, ...result }));
      };
    } catch (e) { fail(errText(e)); }
  }

  stop() {
    const peer = this.peer;
    this.peer = undefined;
    clearTimeout(this.timer);
    this.mic?.getTracks().forEach(t => t.stop());
    this.socket?.close();
    this.channel?.close();
    this.channel = undefined;
    peer?.close();
    this.audio.srcObject = null;
  }
}
