/**
 * vrm-animator.js：讓已經載入的 VRM 角色「活起來」，可以直接接進 KKLC 或其他用 three-vrm 的網頁。
 *
 * 會做：手臂放下（不再 T 字）、眨眼、呼吸、頭部晃動、說話時依音量對嘴、情緒表情、揮手／點頭。
 * 不依賴 three.js（只用 three-vrm 物件本身的 API），所以不會跟網頁原本的 three 版本衝突。
 *
 * 最少的用法（三行）：
 *   import { createVrmAnimator } from "./vrm-animator.js";
 *   const anim = createVrmAnimator(vrm);          // vrm = GLTFLoader 載入後的 gltf.userData.vrm
 *   anim.hookAllAudio();                           // 網頁上任何 <audio>/new Audio() 播放時就自動對嘴
 *   // 在原本的動畫迴圈裡、vrm.update(dt) 之前加一行：
 *   anim.update(dt);
 *
 * 其他接法：
 *   anim.connectAudio(audioElement)                // 只接某一個 <audio>
 *   anim.connectNode(audioNode, audioContext)      // 聲音是用 Web Audio 播的
 *   anim.setLevel(0~1)                             // 自己算音量
 *   anim.setEmotion("happy" | "sad" | "angry" | "relaxed" | "surprised" | null)
 *   anim.play("wave" | "nod")
 *   anim.dispose()
 *
 * 選項：createVrmAnimator(vrm, { blink: true, mouth: true, idle: true, armsDown: true, mouthGain: 4 })
 *   網頁原本已經會眨眼／對嘴的話（例如 KKLC），傳 { blink: false, mouth: false }，這個模組就只負責動作，
 *   不會跟原本的眨眼、對嘴打架；說話時的點頭仍會跟著音量（有接音量來源的話）。
 *
 * 注意：hookAllAudio / connectAudio 用 Web Audio 讀音量；聲音檔若來自別的網域且沒有 CORS 標頭，
 * 瀏覽器會讓讀到的音量都是 0（聲音照常播放），這時改用 connectNode 或請後端加 CORS。
 */

const MOUTH = ["aa", "ih", "ou"];
const EMOTIONS = ["happy", "sad", "angry", "relaxed", "surprised"];

export function createVrmAnimator(vrm, opts = {}) {
  const o = { blink: true, mouth: true, idle: true, armsDown: true, mouthGain: 4, emotionWeight: 0.55, ...opts };
  const h = vrm.humanoid;
  const em = vrm.expressionManager;
  const bone = (n) => (h ? h.getNormalizedBoneNode(n) : null);

  // 手臂方向：VRM 0.x 和 1.0 的左右相反，看左前臂在上臂哪一邊來決定「放下」的正負
  const lower = bone("leftLowerArm");
  const s = lower && lower.position.x < 0 ? 1 : -1;
  const ARM_L = 1.2 * s, ARM_R = -1.2 * s;

  let t = 0, level = 0, mouth = 0, mouthHi = 0, manualLevel = null;
  let blinkT = 2 + Math.random() * 3, blinkPhase = -1;
  let emoTarget = null;
  const emo = Object.fromEntries(EMOTIONS.map((k) => [k, 0]));
  let action = null;

  // ── 音量來源 ──
  let ctx = null;
  const analysers = new Set();
  const wired = new WeakMap();
  let buf = null, fbuf = null;

  function getCtx(c) {
    if (c) return c;
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    return ctx;
  }

  function makeAnalyser(c) {
    const a = c.createAnalyser();
    a.fftSize = 512;
    buf = buf || new Uint8Array(a.fftSize);
    fbuf = fbuf || new Uint8Array(a.frequencyBinCount);
    analysers.add(a);
    return a;
  }

  function connectAudio(el) {
    if (!el || wired.has(el)) return;
    const c = getCtx();
    try {
      const src = c.createMediaElementSource(el);   // 一個元素只能接一次
      const a = makeAnalyser(c);
      src.connect(a);
      a.connect(c.destination);                    // 接上之後聲音改從 Web Audio 出去
      wired.set(el, a);
    } catch (e) {
      console.warn("[vrm-animator] 這個 audio 接不上：", e);
    }
  }

  function connectNode(node, audioCtx) {
    const a = makeAnalyser(getCtx(audioCtx || node.context));
    node.connect(a);                               // 只是旁聽，不會改變原本的輸出
    return a;
  }

  let origPlay = null;
  function hookAllAudio() {
    if (origPlay) return;
    origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      if (this instanceof HTMLAudioElement) connectAudio(this);
      return origPlay.apply(this, args);
    };
    document.querySelectorAll("audio").forEach(connectAudio);
  }

  function readLevel() {
    if (manualLevel != null) return [manualLevel, 0.3];
    let best = 0, hi = 0;
    for (const a of analysers) {
      a.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length);
      if (rms > best) {
        best = rms;
        a.getByteFrequencyData(fbuf);
        let lo = 0, h2 = 0;
        for (let i = 2; i < 24; i++) lo += fbuf[i];
        for (let i = 24; i < 90; i++) h2 += fbuf[i];
        hi = h2 / (lo + h2 + 1);
      }
    }
    return [best, hi];
  }

  function set(name, x, y, z) {
    const b = bone(name);
    if (b) b.rotation.set(x, y, z);
  }

  function update(dt) {
    dt = Math.min(dt || 0, 0.1);
    t += dt;
    // 對嘴：音量 → 張嘴（aa），高頻多一點偏「i」
    const [vol, hi] = readLevel();
    level = vol;
    mouth += ((vol > 0.02 ? Math.min(1, vol * o.mouthGain) : 0) - mouth) * Math.min(1, dt * 18);
    mouthHi += (hi - mouthHi) * Math.min(1, dt * 10);
    if (em) {
      if (o.mouth) {
        em.setValue("aa", mouth * (1 - mouthHi * 0.5));
        em.setValue("ih", mouth * mouthHi * 0.6);
        em.setValue("ou", mouth * (1 - mouthHi) * 0.25);
      }
      if (o.blink) {
        blinkT -= dt;
        if (blinkT <= 0 && blinkPhase < 0) { blinkPhase = 0; blinkT = 2 + Math.random() * 4; }
        let b = 0;
        if (blinkPhase >= 0) { blinkPhase += dt; b = Math.sin(Math.min(1, blinkPhase / 0.16) * Math.PI); if (blinkPhase > 0.16) blinkPhase = -1; }
        em.setValue("blink", b);
      }
      for (const k of EMOTIONS) {
        emo[k] += ((emoTarget === k ? o.emotionWeight : 0) - emo[k]) * Math.min(1, dt * 4);
        em.setValue(k, emo[k]);
      }
    }
    // 呼吸、頭部晃動（說話時點頭多一點）
    if (o.idle) {
      set("spine", Math.sin(t * 1.5) * 0.015, 0, 0);
      set("chest", Math.sin(t * 1.5 + 0.6) * 0.02, 0, 0);
      set("neck", 0, Math.sin(t * 0.45) * 0.04, 0);
      set("head", Math.sin(t * 0.8) * 0.02 + mouth * 0.05, Math.sin(t * 0.33) * 0.05, Math.sin(t * 0.27) * 0.03);
    }
    // 動作
    let wR = 0, wave = 0, nod = 0;
    if (action) {
      const k = (t - action.t0) / action.dur;
      if (k >= 1) action = null;
      else {
        const env = Math.min(1, k * 5, (1 - k) * 5);
        if (action.name === "wave") { wR = env; wave = Math.sin((t - action.t0) * 9); }
        else nod = env * Math.abs(Math.sin((t - action.t0) * 7));
      }
    }
    if (o.armsDown) {
      set("leftUpperArm", 0, 0, ARM_L);
      set("rightUpperArm", 0, 0, ARM_R * (1 - wR * 0.9));
      set("leftLowerArm", 0, 0, 0);
      set("rightLowerArm", 0, 0, -Math.sign(ARM_R) * wR * (1.9 + wave * 0.3));   // 揮手：前臂往上彎、左右擺
    }
    if (nod) { const hb = bone("head"); if (hb) hb.rotation.x += nod * 0.12; }
  }

  return {
    update,
    hookAllAudio,
    connectAudio,
    connectNode,
    setLevel(v) { manualLevel = v == null ? null : Math.max(0, Math.min(1, v)); },
    setEmotion(name) { emoTarget = EMOTIONS.includes(name) ? name : null; },
    play(name) { action = { name, t0: t, dur: name === "wave" ? 2.6 : 1.6 }; },
    get level() { return level; },
    dispose() {
      if (origPlay) { HTMLMediaElement.prototype.play = origPlay; origPlay = null; }
      analysers.clear();
    },
  };
}
