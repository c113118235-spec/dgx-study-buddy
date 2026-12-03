"""3D VRM 學伴：角色在瀏覽器裡用 three-vrm 畫，DGX 只負責「聽懂、想、說」。

跟原本 2D 學伴（wav2lip）的差別：
  - 不做影像：對嘴、眨眼、表情、動作都在使用者的瀏覽器算，DGX 不用 GPU 畫臉，可以同時服務更多人
  - 共用同一套：語音辨識（/asr）、LLM 人設與記憶（llm.py）、語音合成（tts/gftts.py 的 iAI / IndexTTS 順序）

POST /vrm/chat  {sid, text, voice, name}
  回傳 NDJSON，一行一個事件（照順序）：
    {"type":"action","action":"wave"}                          LLM 或關鍵字要做的動作
    {"type":"say","text":"…","emotion":"happy","audio":"<base64>","mime":"audio/wav"}   一句話（文字＋語音）
    {"type":"done"}
GET  /vrm/status  → {"model": true/false}：web/vrm/model.vrm 有沒有放

角色模型：把 VRoid Studio 匯出的 .vrm 放到 web/vrm/model.vrm（不進 git）；
或在網頁上直接選檔案（只在使用者的瀏覽器裡讀，不會上傳）。
"""
from __future__ import annotations

import asyncio
import base64
import os
import re
import sys
import threading
import time
from types import SimpleNamespace

from aiohttp import web

from utils.logger import logger

SID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
MAX_TEXT = 300
MAX_BUSY = int(os.getenv("VRM_MAX", "20"))          # 同時在處理的對話數（瓶頸是語音合成）
IDLE_SEC = 30 * 60                                   # 30 分鐘沒說話就丟掉對話記憶
MODEL_FILE = os.path.join("web", "vrm", "model.vrm")

_sessions: dict = {}                                 # sid → {"s": 假的 avatar_session, "t": 最後使用時間}
_busy = [0]


class _Pose:
    """假的姿勢控制：LLM／關鍵字要動作時記下來，交給瀏覽器做"""

    def __init__(self):
        self.out = None                              # 每次對話時換成這次的輸出函式

    def request(self, act):
        if self.out:
            self.out({"type": "action", "action": act})
        return True, "vrm"

    def busy(self):
        return False


def _opt():
    """主程式的設定（llm_provider、TTS_SERVER 等）"""
    main = sys.modules.get("__main__")
    return getattr(main, "opt", None) or SimpleNamespace(llm_provider="iai", llm_model="", TTS_SERVER="")


def _session(sid: str, name: str):
    now = time.time()
    for k in [k for k, v in _sessions.items() if now - v["t"] > IDLE_SEC]:
        _sessions.pop(k, None)
    e = _sessions.get(sid)
    if e is None:
        s = SimpleNamespace(opt=_opt(), _gf_history=None, _gf_pose=_Pose(), _gf_persona=None,
                            _gf_name=None, _gf_board=None, _gf_voice="female")
        e = _sessions[sid] = {"s": s, "t": now}
    e["t"] = now
    e["s"]._gf_name = name or None
    return e["s"]


def _tts_bytes(text: str, emotion: str, voice: str):
    """用跟 2D 學伴一樣的語音順序（開始畫面選的聲音、iAI、IndexTTS…）合成一句"""
    from tts.gftts import GfTTS
    t = GfTTS.__new__(GfTTS)                         # 不跑 BaseTTS 的初始化（那是給即時對嘴用的）
    t.opt = _opt()
    t.parent = SimpleNamespace(_gf_voice=voice)
    return t._fetch(text, emotion)


def _mime(b: bytes) -> str:
    if b[:4] == b"RIFF":
        return "audio/wav"
    if b[:3] == b"ID3" or b[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"):
        return "audio/mpeg"
    if b[:4] == b"OggS":
        return "audio/ogg"
    return "application/octet-stream"


async def chat(request: web.Request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "格式不對"}, status=400)
    sid = str(body.get("sid", ""))
    text = str(body.get("text", "")).strip()[:MAX_TEXT]
    name = re.sub(r"[^\w一-鿿 ]", "", str(body.get("name", "")))[:12].strip()
    if not SID_RE.match(sid) or not text:
        return web.json_response({"error": "缺少 sid 或 text"}, status=400)
    if _busy[0] >= MAX_BUSY:
        return web.json_response({"error": "現在人太多，稍等一下再說"}, status=503)
    from server import gf_voice
    voice = gf_voice.valid_voice(body.get("voice"))

    import llm
    s = _session(sid, name)
    s._gf_voice = voice
    loop = asyncio.get_running_loop()
    q: asyncio.Queue = asyncio.Queue()

    def out(ev):                                     # LLM 執行緒 → 事件佇列
        loop.call_soon_threadsafe(q.put_nowait, ev)

    def put_msg_txt(t, info=None):                   # llm.py 每想好一句就呼叫一次
        emo = ((info or {}).get("tts") or {}).get("emotion", "neutral")
        out({"type": "_sentence", "text": t, "emotion": emo})

    s.put_msg_txt = put_msg_txt
    s._gf_pose.out = out

    def run_llm():
        try:
            llm.llm_response(text, s, {})
        finally:
            out({"type": "_llm_done"})

    resp = web.StreamResponse(headers={"Content-Type": "application/x-ndjson; charset=utf-8",
                                       "Cache-Control": "no-store", "X-Accel-Buffering": "no"})
    await resp.prepare(request)
    _busy[0] += 1
    t0 = time.time()
    try:
        threading.Thread(target=run_llm, daemon=True).start()
        pending: list = []                           # 照順序：已經開始合成的句子
        llm_done = False

        async def send(ev):
            import json
            await resp.write((json.dumps(ev, ensure_ascii=False) + "\n").encode("utf-8"))

        while True:
            # 先把最前面已經合成好的句子送出去
            while pending and pending[0]["task"].done():
                p = pending.pop(0)
                try:
                    audio = p["task"].result()
                except Exception as e:
                    logger.warning(f"[vrm] 語音合成失敗：{e}")
                    audio = None
                ev = {"type": "say", "text": p["text"], "emotion": p["emotion"]}
                if audio:
                    ev.update(audio=base64.b64encode(audio).decode("ascii"), mime=_mime(audio))
                await send(ev)
            if llm_done and not pending:
                break
            try:
                ev = await asyncio.wait_for(q.get(), timeout=0.05)
            except asyncio.TimeoutError:
                continue
            if ev["type"] == "_sentence":
                task = loop.run_in_executor(None, _tts_bytes, ev["text"], ev["emotion"], voice)
                pending.append({"task": task, "text": ev["text"], "emotion": ev["emotion"]})
            elif ev["type"] == "_llm_done":
                llm_done = True
            elif ev["type"] == "action":
                await send(ev)
        await send({"type": "done"})
        logger.info(f"[vrm] {sid[:6]} 一輪 {time.time() - t0:.1f}s：{text[:30]}")
    except (ConnectionResetError, asyncio.CancelledError):
        logger.info(f"[vrm] {sid[:6]} 使用者中斷")
    finally:
        _busy[0] -= 1
        s._gf_pose.out = None
    return resp


async def status(request):
    return web.json_response({"model": os.path.isfile(MODEL_FILE), "busy": _busy[0], "max": MAX_BUSY})


def setup(app):
    app.router.add_post("/vrm/chat", chat)
    app.router.add_get("/vrm/status", status)
