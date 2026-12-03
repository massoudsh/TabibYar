# سرویس STT خودمیزبان فارسی (ایشو #2) — بر پایهٔ Whisper-base با فاین‌تیون LoRA برای فارسی
# مدل: https://huggingface.co/Paulwalker4884/whisper-persian (Apache-2.0)
#
# این سرویس مستقل از اپ اصلی Node.js اجرا می‌شود (چون به torch/transformers نیاز دارد) و
# قرارداد HttpSTTProvider موجود در app/src/services/sttAdapter.js را برآورده می‌کند:
# بدنهٔ درخواست = بایت خام صوت (WAV)، پاسخ = JSON با کلید `text`.
#
# اجرا طبق docs/build.md فقط روی سرور واقعی (SSH) انجام شود، نه داخل کانتینر کدنویسی —
# نصب torch/transformers یک بیلد سنگین است.

import io
import os

import librosa
import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, HTTPException, Request
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

MODEL_ID = os.environ.get("STT_MODEL_ID", "Paulwalker4884/whisper-persian")
TARGET_SR = 16000

app = FastAPI(title="TabibYar STT Service — whisper-persian")

_state = {"processor": None, "model": None, "device": "cuda" if torch.cuda.is_available() else "cpu"}


@app.on_event("startup")
def load_model():
    _state["processor"] = AutoProcessor.from_pretrained(MODEL_ID)
    _state["model"] = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL_ID).to(_state["device"])
    _state["model"].eval()


@app.get("/health")
def health():
    return {"status": "ok", "model": MODEL_ID, "device": _state["device"]}


@app.post("/transcribe")
async def transcribe(request: Request):
    audio_bytes = bytearray()
    async for chunk in request.stream():
        audio_bytes.extend(chunk)
        if len(audio_bytes) > 10 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="Audio is too large")
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="بدنهٔ درخواست خالی است")

    try:
        audio, sample_rate = sf.read(io.BytesIO(audio_bytes), dtype="float32")
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail=f"فرمت صوتی پشتیبانی نمی‌شود (WAV مورد انتظار است): {exc}",
        )

    if audio.ndim > 1:
        audio = audio.mean(axis=1)

    if not 0 < len(audio) <= sample_rate * 300:
        raise HTTPException(status_code=400, detail="Audio must be between zero and five minutes")

    if sample_rate != TARGET_SR:
        audio = librosa.resample(audio.astype(np.float32), orig_sr=sample_rate, target_sr=TARGET_SR)

    processor = _state["processor"]
    model = _state["model"]
    device = _state["device"]

    if not 0 < len(audio) <= TARGET_SR * 300:
        raise HTTPException(status_code=400, detail="Audio must be between zero and five minutes")

    # Whisper's feature window is 30 seconds; do not silently discard the rest of the encounter.
    text = []
    window = TARGET_SR * 25
    with torch.inference_mode():
        for start in range(0, len(audio), window):
            inputs = processor(audio[start:start + window], sampling_rate=TARGET_SR, return_tensors="pt")
            predicted_ids = model.generate(inputs.input_features.to(device), language="fa", task="transcribe")
            text.append(processor.batch_decode(predicted_ids, skip_special_tokens=True)[0].strip())
    return {"text": "\n".join(filter(None, text))}
