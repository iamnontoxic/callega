//! Little-endian PCM/float RIFF. Bound both input and resampled output independently:
//! even a tiny 1 Hz file can otherwise request gigabytes of memory.
const INVALID: &str = "invalid or unsupported WAV";
fn word(data: &[u8]) -> u16 {
    u16::from_le_bytes([data[0], data[1]])
}
fn dword(data: &[u8]) -> u32 {
    u32::from_le_bytes([data[0], data[1], data[2], data[3]])
}

pub(crate) fn decode(wav: &[u8]) -> Result<Vec<f32>, &'static str> {
    if wav.len() < 12 || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err(INVALID);
    }
    let mut rest = wav
        .get(12..8usize.saturating_add(dword(&wav[4..]) as usize))
        .ok_or(INVALID)?;
    let (mut fmt, mut pcm) = (None, None);
    while !rest.is_empty() {
        let header = rest.get(..8).ok_or(INVALID)?;
        let n = dword(&header[4..]) as usize;
        let body = rest[8..].get(..n).ok_or(INVALID)?;
        match &header[..4] {
            b"fmt " if n >= 16 => fmt = Some(body),
            b"data" => pcm = Some(body),
            _ => {}
        }
        rest = rest[8..].get(n + (n % 2)..).unwrap_or_default();
    }
    let fmt = fmt.ok_or(INVALID)?;
    let pcm = pcm.ok_or(INVALID)?;
    let mut format = word(fmt);
    if format == 0xfffe && fmt.len() >= 40 && word(&fmt[16..]) >= 22 {
        // WAVE_FORMAT_EXTENSIBLE, PCM / IEEE_FLOAT subformat GUID.
        if fmt[26..40] != [0, 0, 0, 0, 16, 0, 128, 0, 0, 170, 0, 56, 155, 113] {
            return Err(INVALID);
        }
        format = word(&fmt[24..]);
    }
    let channels = word(&fmt[2..]) as usize;
    let rate = dword(&fmt[4..]) as u64;
    let bits = word(&fmt[14..]);
    if channels == 0 || rate == 0 || !matches!((format, bits), (1, 8 | 16 | 24 | 32) | (3, 32)) {
        return Err(INVALID);
    }
    let width = bits as usize / 8;
    let block = channels * width;
    if word(&fmt[12..]) as usize != block || pcm.len() % block != 0 || pcm.is_empty() {
        return Err(INVALID);
    }
    let frames = pcm.len() / block;
    let count = (frames as u64 * 16000).div_ceil(rate);
    if count > 16000 * 60 * 60 {
        return Err("WAV duration exceeds one hour");
    }
    let mut mono = Vec::with_capacity(frames);
    for frame in pcm.chunks_exact(block) {
        let mut sum = 0f64;
        for s in frame.chunks_exact(width) {
            let sample = match (format, bits) {
                (3, 32) => f32::from_bits(dword(s)),
                (_, 8) => (s[0] as f32 - 128.) / 128.,
                (_, 16) => word(s) as i16 as f32 / 32768.,
                (_, 24) => i32::from_le_bytes([0, s[0], s[1], s[2]]) as f32 / 2147483648.,
                _ => dword(s) as i32 as f32 / 2147483648.,
            };
            if !sample.is_finite() {
                return Err(INVALID);
            }
            sum += sample as f64;
        }
        mono.push((sum / channels as f64).clamp(-1., 1.) as f32);
    }
    if rate == 16000 {
        return Ok(mono);
    }
    Ok((0..count)
        .map(|i| {
            let pos = i * rate;
            let index = (pos / 16000) as usize;
            let fraction = (pos % 16000) as f32 / 16000.;
            let a = mono[index];
            let b = mono[(index + 1).min(frames - 1)];
            (a + (b - a) * fraction).clamp(-1., 1.)
        })
        .collect())
}

#[cfg(test)]
pub(crate) fn test_wav(format: u16, bits: u16, rate: u32, channels: u16, data: &[u8]) -> Vec<u8> {
    let block = channels * (bits / 8);
    let mut wav = b"RIFF".to_vec();
    wav.extend((36 + data.len() as u32).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(format.to_le_bytes());
    wav.extend(channels.to_le_bytes());
    wav.extend(rate.to_le_bytes());
    wav.extend((rate * block as u32).to_le_bytes());
    wav.extend(block.to_le_bytes());
    wav.extend(bits.to_le_bytes());
    wav.extend(b"data");
    wav.extend((data.len() as u32).to_le_bytes());
    wav.extend(data);
    wav
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stereo_pcm_48k_to_mono_16k() {
        for bits in [8, 16, 24, 32] {
            let mut pcm = Vec::new();
            for amplitude in [64i32, 0, 0, -64, 0, 0] {
                for x in [amplitude, 0] {
                    if bits == 8 {
                        pcm.push((x + 128) as u8)
                    } else {
                        pcm.extend(&(x << (bits - 8)).to_le_bytes()[..bits as usize / 8]);
                    }
                }
            }
            assert_eq!(
                decode(&test_wav(1, bits, 48000, 2, &pcm)).unwrap(),
                [0.25, -0.25]
            );
        }
    }
    #[test]
    fn float_linear_interpolation_and_invalid_audio() {
        let data = [0f32, 0.5, 1., 1., 1., 1.]
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect::<Vec<_>>();
        let wav = test_wav(3, 32, 8000, 3, &data);
        assert_eq!(decode(&wav).unwrap(), [0.5, 0.75, 1., 1.]);
        for n in 0..wav.len() {
            assert!(decode(&wav[..n]).is_err());
        }
        assert!(decode(&test_wav(3, 32, 16000, 1, &f32::NAN.to_le_bytes())).is_err());
        assert!(decode(&test_wav(1, 8, 0, 1, &[1, 2])).is_err());
        assert!(decode(&test_wav(1, 8, 1, 1, &[0; 10000])).is_err());
    }
}
