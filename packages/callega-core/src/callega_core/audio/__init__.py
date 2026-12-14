"""Callega Core audio pipeline: WAV archive, STT, TTS, and transcript store."""

from .stt_client import (
    DEFAULT_POSTPROCESS_URL,
    DEFAULT_STT_URL,
    SttTranscriber,
    build_stt_multipart_body,
    multipart_transcribe_http,
    multipart_transcribe_wav_bytes,
    postprocess_text,
    probe_stt_services,
)
from .transcript import (
    DialogueTranscriptStore,
    DialogueTurn,
    TranscriptStore,
    UtteranceSegment,
    build_dialogue_turns,
)
from .tts_client import (
    DEFAULT_QWEN3_TTS_URL,
    DEFAULT_SILERO_URL,
    DEFAULT_TERATTS_URL,
    QWEN3_VOICES,
    SILERO_VOICES,
    TERATTS_VOICES,
    TtsClient,
    probe_tts_services,
    synthesize_speech_wav,
    warmup_tts,
)
from .wav_archive import (
    ParticipantAudioArchive,
    pcm_to_wav_bytes,
    sanitize_speaker_filename,
    write_pcm_to_wav,
)

__all__ = [
    "DEFAULT_POSTPROCESS_URL",
    "DEFAULT_QWEN3_TTS_URL",
    "DEFAULT_SILERO_URL",
    "DEFAULT_STT_URL",
    "DEFAULT_TERATTS_URL",
    "DialogueTranscriptStore",
    "DialogueTurn",
    "ParticipantAudioArchive",
    "QWEN3_VOICES",
    "SILERO_VOICES",
    "SttTranscriber",
    "TERATTS_VOICES",
    "TranscriptStore",
    "TtsClient",
    "UtteranceSegment",
    "build_dialogue_turns",
    "build_stt_multipart_body",
    "multipart_transcribe_http",
    "multipart_transcribe_wav_bytes",
    "pcm_to_wav_bytes",
    "postprocess_text",
    "probe_stt_services",
    "probe_tts_services",
    "sanitize_speaker_filename",
    "synthesize_speech_wav",
    "warmup_tts",
    "write_pcm_to_wav",
]
