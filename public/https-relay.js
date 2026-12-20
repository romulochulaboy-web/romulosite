(() => {
  "use strict";
  const RATE = 16000;
  const AUDIO_CONTEXT = window.AudioContext || window.webkitAudioContext;
  class HttpsRelay {
    constructor({ send, localStream, localVideo, render }) {
      this.send = send;
      this.localStream = localStream;
      this.localVideo = localVideo;
      this.render = render;
      this.receivers = new Map();
      this.canvas = document.createElement("canvas");
      this.ctx = null;
      this.timer = null;
      this.audioNodes = null;
      this.encoding = false;
      this.generation = 0;
      const resume = () => { if (this.ctx) this.unlock(); };
      document.addEventListener("pointerdown", resume, { passive: true });
      document.addEventListener("keydown", resume, { passive: true });
    }
    unlock() {
      if (!AUDIO_CONTEXT) return null;
      try {
        if (!this.ctx || this.ctx.state === "closed") this.ctx = new AUDIO_CONTEXT();
        if (this.ctx.state === "suspended" && (navigator.userActivation?.isActive || !navigator.userActivation)) this.ctx.resume().catch(() => {});
        return this.ctx;
      } catch { return null; }
    }
    demand(active) {
      if (!active || !this.localStream()) { this.stopSending(); return; }
      if (!this.timer) {
        this.generation++;
        this.timer = setInterval(() => this.frame(), 185);
        this.frame();
      }
      if (!this.audioNodes) this.startAudio();
    }
    stopSending() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.generation++;
      if (this.audioNodes) {
        for (const node of this.audioNodes) try { node.disconnect(); } catch {}
      }
      this.audioNodes = null;
    }
    frame() {
      const v = this.localVideo();
      if (!v || !v.videoWidth || v.readyState < 2 || this.encoding || !this.timer) return;
      this.encoding = true;
      const generation = this.generation;
      try {
        const scale = Math.min(1, 640 / v.videoWidth, 360 / v.videoHeight);
        this.canvas.width = Math.max(1, Math.round(v.videoWidth * scale));
        this.canvas.height = Math.max(1, Math.round(v.videoHeight * scale));
        this.canvas.getContext("2d", { alpha: false }).drawImage(v, 0, 0, this.canvas.width, this.canvas.height);
        let payload = this.canvas.toDataURL("image/jpeg", 0.55).split(",")[1];
        if (payload && payload.length > 48 * 1024) payload = this.canvas.toDataURL("image/jpeg", 0.25).split(",")[1];
        if (generation === this.generation && payload && payload.length <= 48 * 1024) this.send({ type: "relay-frame", payload });
      } catch {} finally { this.encoding = false; }
    }
    startAudio() {
      const stream = this.localStream();
      if (!stream || !stream.getAudioTracks().length) return;
      const ctx = this.unlock();
      if (!ctx || !ctx.createScriptProcessor) return;
      try {
        const source = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
        const processor = ctx.createScriptProcessor(2048, 1, 1);
        const silence = ctx.createGain();
        silence.gain.value = 0;
        processor.onaudioprocess = event => {
          if (!this.timer) return;
          const input = event.inputBuffer.getChannelData(0);
          const ratio = event.inputBuffer.sampleRate / RATE;
          const pcm = new Int16Array(Math.floor(input.length / ratio));
          for (let i = 0; i < pcm.length; i++) {
            const j = Math.floor(i * ratio);
            pcm[i] = Math.round(Math.max(-1, Math.min(1, input[j] || 0)) * 32767);
          }
          const bytes = new Uint8Array(pcm.buffer);
          let binary = "";
          for (const b of bytes) binary += String.fromCharCode(b);
          if (binary) this.send({ type: "relay-audio", payload: btoa(binary) });
        };
        source.connect(processor);
        processor.connect(silence);
        silence.connect(ctx.destination);
        this.audioNodes = [source, processor, silence];
      } catch { /* Video remains available if audio is unsupported. */ }
    }
    subscribe(id) {
      if (!this.receivers.has(id)) this.receivers.set(id, { stream: new MediaStream(), lastFrame: 0, lastRequest: 0, audioStart: 0 });
      const rec = this.receivers.get(id);
      if (Date.now() - rec.lastRequest >= 5000) {
        rec.lastRequest = Date.now();
        this.send({ type: "relay-subscribe", to: id });
      }
    }
    get(id) { return this.receivers.get(id); }
    unsubscribe(id, notify = true) {
      const rec = this.receivers.get(id);
      if (notify) this.send({ type: "relay-unsubscribe", to: id });
      if (!rec) return;
      if (rec.destination) try { rec.destination.disconnect(); } catch {}
      rec.stream.getTracks().forEach(track => track.stop());
      this.receivers.delete(id);
    }
    reset() {
      this.stopSending();
      for (const id of this.receivers.keys()) this.unsubscribe(id, false);
    }
    receive(data) {
      const rec = this.receivers.get(data.from);
      if (!rec || typeof data.payload !== "string") return;
      if (data.type === "relay-frame") {
        if (!data.payload.length || data.payload.length > 48 * 1024) return;
        rec.lastFrame = Date.now();
        rec.image = "data:image/jpeg;base64," + data.payload;
        this.render(data.from, rec);
        return;
      }
      if (data.type !== "relay-audio" || data.payload.length > 8192) return;
      const ctx = this.unlock();
      if (!ctx) return;
      try {
        if (!rec.destination) {
          rec.destination = ctx.createMediaStreamDestination();
          rec.stream = rec.destination.stream;
          if (rec.image) this.render(data.from, rec);
        }
        if (ctx.state !== "running") return;
        const bytes = Uint8Array.from(atob(data.payload), c => c.charCodeAt(0));
        if (!bytes.length || bytes.length % 2) return;
        const pcm = new Int16Array(bytes.buffer);
        const buffer = ctx.createBuffer(1, pcm.length, RATE);
        const samples = buffer.getChannelData(0);
        for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
        if (rec.audioStart > ctx.currentTime + 0.3) return;
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(rec.destination);
        rec.audioStart = Math.max(ctx.currentTime + 0.025, rec.audioStart);
        source.start(rec.audioStart);
        rec.audioStart += buffer.duration;
        source.onended = () => source.disconnect();
      } catch {}
    }
  }
  window.HttpsRelay = HttpsRelay;
})();
