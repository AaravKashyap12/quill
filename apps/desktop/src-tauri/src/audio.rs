use anyhow::{anyhow, Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, Stream, StreamConfig};
use std::sync::{Arc, Mutex};

pub const WHISPER_SAMPLE_RATE: u32 = 16_000;
pub const VISUALIZER_BARS: usize = 12;

#[cfg(target_os = "macos")]
const MICROPHONE_HELP: &str =
    "Enable Quill under Microphone in macOS privacy settings: System Preferences → Security & Privacy → Privacy on Monterey, or System Settings → Privacy & Security on Ventura and later. Then try again.";
#[cfg(not(target_os = "macos"))]
const MICROPHONE_HELP: &str =
    "Check that a microphone is connected and allowed for Quill, then try again.";

pub struct AudioSnapshot {
    pub samples: Vec<f32>,
    pub duration_ms: u64,
}

pub struct AudioCapture {
    stream: Option<Stream>,
    samples: Arc<Mutex<Vec<f32>>>,
    visual_levels: Arc<Mutex<[f32; VISUALIZER_BARS]>>,
    source_sample_rate: u32,
    error: Arc<Mutex<Option<String>>>,
    pub device_name: String,
}

pub fn input_devices() -> Result<Vec<String>> {
    let host = cpal::default_host();
    let mut devices = host
        .input_devices()
        .with_context(|| format!("Could not enumerate audio input devices. {MICROPHONE_HELP}"))?
        .filter_map(|device| device.name().ok())
        .collect::<Vec<_>>();
    devices.sort();
    devices.dedup();
    Ok(devices)
}

impl AudioCapture {
    pub fn start(selected_device: Option<&str>) -> Result<Self> {
        let host = cpal::default_host();
        let device = if let Some(selected) = selected_device {
            host.input_devices()
                .with_context(|| {
                    format!("Could not enumerate audio input devices. {MICROPHONE_HELP}")
                })?
                .find(|device| device.name().is_ok_and(|name| name == selected))
                .ok_or_else(|| anyhow!("configured microphone is unavailable: {selected}"))?
        } else {
            host.default_input_device()
                .with_context(|| format!("No default microphone is available. {MICROPHONE_HELP}"))?
        };
        let device_name = device
            .name()
            .unwrap_or_else(|_| "Unknown microphone".into());
        let supported = device.default_input_config().with_context(|| {
            format!("Could not read the format for microphone '{device_name}'. {MICROPHONE_HELP}")
        })?;
        let source_sample_rate = supported.sample_rate().0;
        let config: StreamConfig = supported.clone().into();
        let channels = config.channels as usize;
        let samples = Arc::new(Mutex::new(Vec::<f32>::with_capacity(
            source_sample_rate as usize * 30,
        )));
        let visual_levels = Arc::new(Mutex::new([0.0; VISUALIZER_BARS]));
        let error = Arc::new(Mutex::new(None::<String>));
        let error_sink = Arc::clone(&error);
        let on_error = move |stream_error: cpal::StreamError| {
            if let Ok(mut current) = error_sink.lock() {
                *current = Some(stream_error.to_string());
            }
        };

        let stream = match supported.sample_format() {
            SampleFormat::F32 => {
                let sink = Arc::clone(&samples);
                let meter = Arc::clone(&visual_levels);
                device
                    .build_input_stream(
                        &config,
                        move |data: &[f32], _| {
                            append_mono(&sink, &meter, data, channels, |value| value)
                        },
                        on_error,
                        None,
                    )
                    .with_context(|| {
                        format!("Could not open microphone '{device_name}'. {MICROPHONE_HELP}")
                    })?
            }
            SampleFormat::I16 => {
                let sink = Arc::clone(&samples);
                let meter = Arc::clone(&visual_levels);
                device
                    .build_input_stream(
                        &config,
                        move |data: &[i16], _| {
                            append_mono(&sink, &meter, data, channels, |value| {
                                value as f32 / 32_768.0
                            })
                        },
                        on_error,
                        None,
                    )
                    .with_context(|| {
                        format!("Could not open microphone '{device_name}'. {MICROPHONE_HELP}")
                    })?
            }
            SampleFormat::U16 => {
                let sink = Arc::clone(&samples);
                let meter = Arc::clone(&visual_levels);
                device
                    .build_input_stream(
                        &config,
                        move |data: &[u16], _| {
                            append_mono(&sink, &meter, data, channels, |value| {
                                (value as f32 - 32_768.0) / 32_768.0
                            })
                        },
                        on_error,
                        None,
                    )
                    .with_context(|| {
                        format!("Could not open microphone '{device_name}'. {MICROPHONE_HELP}")
                    })?
            }
            format => return Err(anyhow!("unsupported microphone sample format: {format:?}")),
        };
        stream.play().with_context(|| {
            format!("Could not start microphone '{device_name}'. {MICROPHONE_HELP}")
        })?;

        tracing::info!(
            device = %device_name,
            sample_rate = source_sample_rate,
            channels,
            format = ?supported.sample_format(),
            "microphone capture started"
        );

        Ok(Self {
            stream: Some(stream),
            samples,
            visual_levels,
            source_sample_rate,
            error,
            device_name,
        })
    }

    // Copy only a short tail under the capture lock. Full audio stays available
    // for the final pass and the separate recovery checkpoint.
    pub fn preview(&self) -> Result<AudioSnapshot> {
        let source = {
            let samples = self.sample_buffer()?;
            let limit = self.source_sample_rate as usize * 12;
            samples[samples.len().saturating_sub(limit)..].to_vec()
        };
        Ok(self.resampled(source))
    }

    pub fn snapshot(&self) -> Result<AudioSnapshot> {
        let source = self.sample_buffer()?.clone();
        Ok(self.resampled(source))
    }

    pub fn finish(&mut self) -> Result<AudioSnapshot> {
        // Release the microphone before filtering, recovery writes or cloud I/O.
        drop(self.stream.take());
        let source = std::mem::take(&mut *self.sample_buffer()?);
        Ok(self.resampled(source))
    }

    fn sample_buffer(&self) -> Result<std::sync::MutexGuard<'_, Vec<f32>>> {
        if let Some(message) = self.error.lock().ok().and_then(|error| error.clone()) {
            return Err(anyhow!(
                "Microphone stream failed: {message}. {MICROPHONE_HELP}"
            ));
        }
        self.samples
            .lock()
            .map_err(|_| anyhow!("microphone sample buffer was poisoned"))
    }

    fn resampled(&self, source: Vec<f32>) -> AudioSnapshot {
        let duration_ms = source.len() as u64 * 1_000 / u64::from(self.source_sample_rate.max(1));
        let samples = if self.source_sample_rate == WHISPER_SAMPLE_RATE {
            source
        } else {
            resample_audio(&source, self.source_sample_rate, WHISPER_SAMPLE_RATE)
        };
        AudioSnapshot {
            samples,
            duration_ms,
        }
    }

    pub(crate) fn visual_levels_handle(&self) -> Arc<Mutex<[f32; VISUALIZER_BARS]>> {
        Arc::clone(&self.visual_levels)
    }
}

fn append_mono<T: Copy>(
    sink: &Arc<Mutex<Vec<f32>>>,
    visual_levels: &Arc<Mutex<[f32; VISUALIZER_BARS]>>,
    data: &[T],
    channels: usize,
    convert: impl Fn(T) -> f32,
) {
    let mut chunk = Vec::with_capacity(data.len() / channels.max(1));
    let Ok(mut output) = sink.lock() else {
        return;
    };
    for frame in data.chunks_exact(channels.max(1)) {
        let sum = frame.iter().copied().map(&convert).sum::<f32>();
        let mono = sum / frame.len() as f32;
        output.push(mono);
        chunk.push(mono);
    }
    drop(output);
    update_visual_levels(visual_levels, &chunk);
}

fn update_visual_levels(visual_levels: &Arc<Mutex<[f32; VISUALIZER_BARS]>>, samples: &[f32]) {
    if samples.is_empty() {
        return;
    }
    let Ok(mut current) = visual_levels.lock() else {
        return;
    };
    let overall_rms =
        (samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32).sqrt();
    // Use a fixed noise floor so the meter remains proportional to the user's
    // voice instead of normalising every callback to the same apparent volume.
    // The mild power curve keeps quiet speech visible while preserving plenty
    // of headroom for louder speech.
    let envelope = (((overall_rms - 0.002).max(0.0) / 0.078).clamp(0.0, 1.0)).powf(0.68);
    for (index, level) in current.iter_mut().enumerate() {
        let start = index * samples.len() / VISUALIZER_BARS;
        let end = ((index + 1) * samples.len() / VISUALIZER_BARS)
            .max(start + 1)
            .min(samples.len());
        let bucket = &samples[start.min(samples.len() - 1)..end];
        let bucket_rms =
            (bucket.iter().map(|sample| sample * sample).sum::<f32>() / bucket.len() as f32).sqrt();
        let shape = if overall_rms > 0.000_01 {
            (bucket_rms / overall_rms).clamp(0.35, 1.35)
        } else {
            0.0
        };
        let target = (envelope * (0.58 + shape * 0.42)).clamp(0.0, 1.0);
        let smoothing = if target > *level { 0.62 } else { 0.2 };
        *level += (target - *level) * smoothing;
    }
}

fn resample_audio(input: &[f32], input_rate: u32, output_rate: u32) -> Vec<f32> {
    if input.is_empty() || input_rate == 0 || output_rate == 0 {
        return Vec::new();
    }
    if input_rate == output_rate {
        return input.to_vec();
    }
    #[cfg(target_os = "macos")]
    if input_rate > output_rate {
        return downsample_filtered(input, input_rate, output_rate);
    }
    let output_len = input.len() * output_rate as usize / input_rate as usize;
    let ratio = input_rate as f64 / output_rate as f64;
    (0..output_len)
        .map(|index| {
            let position = index as f64 * ratio;
            let left = position.floor() as usize;
            let right = (left + 1).min(input.len() - 1);
            let fraction = (position - left as f64) as f32;
            input[left] * (1.0 - fraction) + input[right] * fraction
        })
        .collect()
}

/// Downsample completed Mac capture snapshots without folding ultrasonic and
/// upper-band microphone noise into the 16 kHz recognizer's speech band.
/// Filtering stays outside the capture callback and its sample-buffer lock.
#[cfg(any(target_os = "macos", test))]
fn downsample_filtered(input: &[f32], input_rate: u32, output_rate: u32) -> Vec<f32> {
    let output_len = input.len() * output_rate as usize / input_rate as usize;
    if output_len == 0 {
        return Vec::new();
    }
    let ratio = f64::from(input_rate) / f64::from(output_rate);
    let radius = (16.0 * ratio).ceil() as usize;
    // Leave a transition band below the output Nyquist limit. This retains
    // the lower speech band while suppressing frequencies that would alias.
    let cutoff = 0.45 / ratio;
    let mut taps = (0..=2 * radius)
        .map(|index| {
            let distance = index as f64 - radius as f64;
            let sinc = if index == radius {
                2.0 * cutoff
            } else {
                (std::f64::consts::TAU * cutoff * distance).sin()
                    / (std::f64::consts::PI * distance)
            };
            let window = 0.5 + 0.5 * (std::f64::consts::PI * distance / radius as f64).cos();
            sinc * window
        })
        .collect::<Vec<_>>();
    let gain = taps.iter().sum::<f64>();
    for tap in &mut taps {
        *tap /= gain;
    }
    let filtered = |center: usize| {
        taps.iter()
            .enumerate()
            .map(|(index, weight)| {
                // Extend both edges rather than fading a short recording with
                // zero padding. A centered filter adds no word-timing delay.
                let source = (center + index).saturating_sub(radius).min(input.len() - 1);
                f64::from(input[source]) * weight
            })
            .sum::<f64>()
    };
    (0..output_len)
        .map(|index| {
            let position = index as f64 * ratio;
            let left = position.floor() as usize;
            let fraction = position - left as f64;
            let first = filtered(left);
            if fraction == 0.0 {
                first as f32
            } else {
                let second = filtered((left + 1).min(input.len() - 1));
                (first * (1.0 - fraction) + second * fraction) as f32
            }
        })
        .collect()
}

pub fn pcm16_wav(samples: &[f32]) -> Vec<u8> {
    let data_size = (samples.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_size as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_size).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16_u32.to_le_bytes());
    wav.extend_from_slice(&1_u16.to_le_bytes());
    wav.extend_from_slice(&1_u16.to_le_bytes());
    wav.extend_from_slice(&WHISPER_SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(WHISPER_SAMPLE_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2_u16.to_le_bytes());
    wav.extend_from_slice(&16_u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_size.to_le_bytes());
    for sample in samples {
        let value = (sample.clamp(-1.0, 1.0) * i16::MAX as f32).round() as i16;
        wav.extend_from_slice(&value.to_le_bytes());
    }
    wav
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_is_bounded_and_never_consumes_the_final_recording() {
        let mut samples = vec![0.25; 13 * WHISPER_SAMPLE_RATE as usize];
        samples[..WHISPER_SAMPLE_RATE as usize].fill(0.5);
        let mut capture = AudioCapture {
            stream: None,
            samples: Arc::new(Mutex::new(samples.clone())),
            visual_levels: Default::default(),
            source_sample_rate: WHISPER_SAMPLE_RATE,
            error: Default::default(),
            device_name: "test".into(),
        };
        let preview = capture.preview().unwrap();
        assert_eq!(preview.duration_ms, 12_000);
        assert!(preview.samples.iter().all(|s| *s == 0.25));
        assert_eq!(capture.finish().unwrap().samples, samples);
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires a Mac with an authorized microphone"]
    fn named_microphone_releases_callbacks_on_finish_and_drop() {
        let name = cpal::default_host()
            .default_input_device()
            .unwrap()
            .name()
            .unwrap();
        for finish in [true, false, true, false] {
            let mut capture = AudioCapture::start(Some(&name)).unwrap();
            let samples = Arc::downgrade(&capture.samples);
            if finish {
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
                while capture.samples.lock().unwrap().is_empty()
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                let audio = capture.finish().unwrap();
                assert!(
                    !audio.samples.is_empty(),
                    "no microphone samples before release"
                );
                assert_eq!(
                    samples.strong_count(),
                    1,
                    "callback still owns the buffer during final processing"
                );
            }
            drop(capture);
            assert!(
                samples.upgrade().is_none(),
                "callback outlived its recording"
            );
        }
    }

    #[test]
    fn writes_valid_whisper_wav_header() {
        let wav = pcm16_wav(&vec![0.0; WHISPER_SAMPLE_RATE as usize]);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(wav.len(), 44 + WHISPER_SAMPLE_RATE as usize * 2);
    }

    #[test]
    fn resamples_to_sixteen_kilohertz() {
        let output = resample_audio(&vec![0.25; 48_000], 48_000, WHISPER_SAMPLE_RATE);
        assert_eq!(output.len(), 16_000);
        assert!(output
            .iter()
            .all(|sample| (*sample - 0.25).abs() < f32::EPSILON));
    }

    #[test]
    fn visual_meter_tracks_speech_volume_and_decays_smoothly() {
        let levels = Arc::new(Mutex::new([0.0; VISUALIZER_BARS]));
        let quiet = (0..480)
            .map(|index| ((index as f32 * 0.19).sin()) * 0.008)
            .collect::<Vec<_>>();
        let loud = (0..480)
            .map(|index| ((index as f32 * 0.19).sin()) * 0.08)
            .collect::<Vec<_>>();

        update_visual_levels(&levels, &quiet);
        let quiet_peak = levels.lock().unwrap().iter().copied().fold(0.0, f32::max);
        update_visual_levels(&levels, &loud);
        let loud_peak = levels.lock().unwrap().iter().copied().fold(0.0, f32::max);
        update_visual_levels(&levels, &vec![0.0; 480]);
        let decay_peak = levels.lock().unwrap().iter().copied().fold(0.0, f32::max);

        assert!(quiet_peak > 0.05, "quiet speech should remain visible");
        assert!(
            loud_peak > quiet_peak * 1.8,
            "louder speech should draw taller bars"
        );
        assert!(
            decay_peak < loud_peak && decay_peak > 0.0,
            "silence should decay, not snap"
        );
    }

    fn test_tone(rate: u32, frequency: f64) -> Vec<f32> {
        (0..rate / 10)
            .map(|index| {
                (std::f64::consts::TAU * frequency * f64::from(index) / f64::from(rate)).sin()
                    as f32
            })
            .collect()
    }

    fn interior_rms(samples: &[f32]) -> f32 {
        // Exclude the finite recording's edge extension from spectral checks.
        let interior = &samples[128..samples.len() - 128];
        (interior.iter().map(|sample| sample * sample).sum::<f32>() / interior.len() as f32).sqrt()
    }

    #[test]
    fn filtered_downsampling_rejects_frequencies_above_the_output_nyquist_limit() {
        for input_rate in [44_100, 48_000, 96_000] {
            for frequency in [8_200.0, 9_000.0, 10_000.0, 12_000.0] {
                let input = test_tone(input_rate, frequency);
                let output = downsample_filtered(&input, input_rate, WHISPER_SAMPLE_RATE);
                assert_eq!(output.len(), 1_600);
                assert!(
                    interior_rms(&output) < 0.005,
                    "{input_rate} Hz input must not alias a {frequency} Hz tone into speech"
                );
            }
        }
    }

    #[test]
    fn filtered_downsampling_preserves_speech_band_energy() {
        for input_rate in [44_100, 48_000, 96_000] {
            for frequency in [1_000.0, 6_000.0] {
                let input = test_tone(input_rate, frequency);
                let output = downsample_filtered(&input, input_rate, WHISPER_SAMPLE_RATE);
                let rms = interior_rms(&output);
                assert!(
                    (0.63..0.78).contains(&rms),
                    "{input_rate} Hz input must retain speech-band energy at {frequency} Hz: {rms}"
                );
            }
        }
    }

    #[test]
    fn filtered_downsampling_preserves_short_constant_recordings_and_timing() {
        for input_rate in [44_100, 48_000, 96_000] {
            for length in [1, 17, 1_000] {
                let input = vec![0.25; length];
                let output = downsample_filtered(&input, input_rate, WHISPER_SAMPLE_RATE);
                assert_eq!(
                    output.len(),
                    length * WHISPER_SAMPLE_RATE as usize / input_rate as usize
                );
                assert!(output.iter().all(|sample| (*sample - 0.25).abs() < 0.00001));
            }

            let mut impulse = vec![0.0; input_rate as usize / 10];
            impulse[input_rate as usize / 100] = 1.0;
            let output = downsample_filtered(&impulse, input_rate, WHISPER_SAMPLE_RATE);
            let peak = output
                .iter()
                .enumerate()
                .max_by(|(_, left), (_, right)| left.abs().total_cmp(&right.abs()))
                .unwrap()
                .0;
            assert_eq!(peak, 160, "resampling must not shift word timing");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_capture_dispatch_uses_the_antialias_filter() {
        let input = test_tone(48_000, 10_000.0);
        let output = resample_audio(&input, 48_000, WHISPER_SAMPLE_RATE);
        assert!(interior_rms(&output) < 0.005);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_mac_capture_retains_its_existing_linear_conversion() {
        let input = [0.0, 0.2, -0.3, 0.4, 0.1, -0.1];
        assert_eq!(
            resample_audio(&input, 48_000, WHISPER_SAMPLE_RATE),
            [0.0, 0.4]
        );
    }

    #[test]
    fn filtered_downsampling_keeps_speech_when_high_frequency_noise_is_present() {
        for input_rate in [44_100, 48_000, 96_000] {
            let speech = test_tone(input_rate, 1_000.0);
            let noise = test_tone(input_rate, 10_000.0);
            let mixed = speech
                .iter()
                .zip(noise)
                .map(|(voice, noise)| (voice + noise) * 0.5)
                .collect::<Vec<_>>();
            let actual = downsample_filtered(&mixed, input_rate, WHISPER_SAMPLE_RATE);
            let expected = test_tone(WHISPER_SAMPLE_RATE, 1_000.0);
            let error = actual
                .iter()
                .zip(expected)
                .map(|(actual, expected)| actual - expected * 0.5)
                .collect::<Vec<_>>();
            assert!(interior_rms(&error) < 0.01);
        }
    }

    #[test]
    fn resampling_handles_empty_invalid_and_unchanged_rates() {
        assert!(resample_audio(&[], 48_000, WHISPER_SAMPLE_RATE).is_empty());
        assert!(resample_audio(&[0.25], 0, WHISPER_SAMPLE_RATE).is_empty());
        assert!(resample_audio(&[0.25], 48_000, 0).is_empty());
        let input = [0.1, -0.2, 0.3];
        assert_eq!(
            resample_audio(&input, WHISPER_SAMPLE_RATE, WHISPER_SAMPLE_RATE),
            input
        );
        assert_eq!(
            resample_audio(&[0.0, 1.0], 8_000, WHISPER_SAMPLE_RATE),
            [0.0, 0.5, 1.0, 1.0]
        );
    }
}
