# 语音转文字自检用的录音

`scripts/check-voice.js` 用它们走一遍真的链路：界面解码 OGG/Opus → 本机转文字（`src/local-asr.js`）。
都转成了 WhatsApp 语音一样的 16 kHz 单声道 Opus（24 kbps）。

- `en-jfk.ogg`：肯尼迪 1961 年就职演说里的一句（美国政府作品，公有领域），取自 whisper.cpp 的 `samples/jfk.wav`。
- `de-fleurs.ogg`：Google FLEURS 德语测试集的一条（CC BY 4.0，https://huggingface.co/datasets/google/fleurs），
  原文：Er griff auch alles an, was ins Wasser kam; selbst ein großer Dinosaurier wie der T. Rex war ihm nicht gewachsen.
