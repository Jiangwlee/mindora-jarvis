# Speech transcription (ASR)

English · [简体中文](asr.zh-CN.md) · [Developer guide](index.md)

The voice model receives audio directly. ASR separately produces text for conversation history, titles and background tasks. If the transcript is missing, first check whether the model can hear you and whether the interface is receiving text.

| Mode | Data flow | Settings |
| --- | --- | --- |
| On device (default) | Streaming recognition produces interim text. An offline model finalizes each recording segment. | `asr.provider=local`. The first run may download models. |
| Remote | A separate copy of the audio goes to the transcription service. | `asr.provider=remote`. If local models are ready, `remoteFallbackLocal` can take over. |

Local transcription only determines where recognition happens. A remote voice endpoint still receives the call audio. See [data and privacy](user-guide.md).

**Language support:** local models recognize Chinese, English, Cantonese, Japanese and Korean. Paraformer supports only Chinese and English. Set `asr.localLanguage` accordingly. Unsupported speech, such as Portuguese, French or Russian, may appear as Chinese characters. For these languages, use `asr.provider=remote`, select `remoteProvider=openai-compatible` or `custom-http`, and set `language` to the appropriate code, such as `pt`. With `remoteFallbackLocal` on (the default), segments that fail remotely still use the local language setting, which defaults to Chinese.

- **Status and downloads:** `GET /api/v1/asr/status`. Check `asr.localLanguage` if the language detector misclassifies short Chinese phrases.
- **Offline use:** point `CPM_ASR_MODELS_DIR` at a prepared model directory and set `CPM_ASR_AUTO_DOWNLOAD=0`.
- **Implementation:** [recording segmentation](../packages/core/src/plugins/recording/vad.ts) → [ASR plugin](../packages/core/src/plugins/asr/) → `utterances.text`. The [uplink tests](../packages/core/test/uplink-audio-chain.test.ts) use synthetic audio.

[Settings](config-reference.md#asr) · [Troubleshooting](user-guide.md)
