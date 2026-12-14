//! DTO и утилиты для локальной быстрой диктовки (GigaAM-v4 + опциональный postprocess).
//!
//! Критический инвариант: в multipart-запросе к GigaAM-v4 поле `language`
//! **строго отсутствует** (даже `ru`), иначе локальный endpoint возвращает HTTP 400.

use serde::{Deserialize, Serialize};

/// Режим активации горячей клавиши диктовки.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DictationMode {
    /// Удерживать сочетание клавиш во время речи (отпустить — распознать).
    #[default]
    Hold,
    /// Одно нажатие — начать запись, следующее — остановить и распознать.
    Toggle,
}

/// Стадия конечного автомата быстрой диктовки.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DictationStateKind {
    #[default]
    Disabled,
    Idle,
    Starting,
    Recording,
    Transcribing,
    Copying,
    Copied,
    Cancelled,
    Error,
}

/// Ответ локального эндпоинта `POST /api/v1/dictation/transcribe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DictationTranscribeResponse {
    pub text: String,
    pub model: String,
    pub postprocessed: bool,
    pub duration_ms: u64,
}

/// Проверяет минимальный заголовок RIFF/WAVE (PCM WAV >= 44 байт).
pub fn is_valid_wav_header(bytes: &[u8]) -> bool {
    bytes.len() > 44 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

/// Строит OpenAI-совместимое тело `multipart/form-data` для локального GigaAM-v4
/// строго с полями `model`, `response_format=json`, `file` и **БЕЗ `language`**.
pub fn build_gigaam_multipart_body(
    wav_bytes: &[u8],
    filename: &str,
    model: &str,
    boundary: &str,
) -> Vec<u8> {
    let eff_model = if model.trim().is_empty() {
        "gigaam-v4"
    } else {
        model.trim()
    };
    let eff_filename = if filename.trim().is_empty() {
        "dictation.wav"
    } else {
        filename.trim()
    };

    let mut body = Vec::with_capacity(wav_bytes.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{eff_model}\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{eff_filename}\"\r\nContent-Type: audio/wav\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(wav_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// Очищает распознанный текст: схлопывает пробелы и отфильтровывает пустую пунктуацию/шум.
pub fn clean_dictation_text(raw: &str) -> String {
    let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let has_meaningful = trimmed.chars().any(|c| c.is_alphanumeric());
    if !has_meaningful {
        return String::new();
    }
    trimmed.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gigaam_multipart_strictly_omits_language() {
        let wav = b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x80\x3e\x00\x00\x00\x7d\x00\x00\x02\x00\x10\x00data\x04\x00\x00\x00\x01\x00\x02\x00";
        let body = build_gigaam_multipart_body(wav, "dictation.wav", "gigaam-v4", "----TestBound");
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"model\"\r\n\r\ngigaam-v4"));
        assert!(text.contains("name=\"response_format\"\r\n\r\njson"));
        assert!(text.contains("name=\"file\"; filename=\"dictation.wav\""));
        assert!(text.contains("Content-Type: audio/wav"));
        assert!(!text.contains("name=\"language\""));
    }

    #[test]
    fn wav_header_validation_works() {
        let mut good = vec![0u8; 46];
        good[0..4].copy_from_slice(b"RIFF");
        good[8..12].copy_from_slice(b"WAVE");
        assert!(is_valid_wav_header(&good));
        assert!(!is_valid_wav_header(b"RIFF0000WAVE"));
        assert!(!is_valid_wav_header(&vec![0u8; 64]));
    }

    #[test]
    fn clean_dictation_text_strips_noise_only() {
        assert_eq!(clean_dictation_text("  ... — ! ? "), "");
        assert_eq!(
            clean_dictation_text("  Привет,   мир!  "),
            "Привет, мир!"
        );
    }
}
