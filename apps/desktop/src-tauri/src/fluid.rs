use crate::asr::AsrPass;
use crate::downloads::{download_to_file, emit_progress, user_model_dir};
use anyhow::{bail, Context, Result};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::io::AsyncWriteExt;

pub const ID: &str = "fluid-speech-pro";
const BASE: &str = "https://huggingface.co/FluidVoice-Labs/fluid-speech-pro-coreml/resolve/3b9d38a93d606f84011e5a0a669b7ea146375a22";

pub fn supported() -> bool {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        objc2::available!(macos = 15.0)
    }
    #[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
    {
        false
    }
}

fn files() -> Vec<(&'static str, u64, &'static str)> {
    serde_json::from_str(include_str!("fluid_files.json")).expect("bundled Fluid model registry")
}

pub async fn download(
    app: &AppHandle,
    cancelled: &Arc<RwLock<HashSet<String>>>,
) -> Result<(), String> {
    if !supported() {
        return Err("Fluid requires Apple Silicon and macOS 15 or later.".into());
    }
    install(&user_model_dir(app)?, cancelled, |n, total| {
        emit_progress(app, ID, n, total)
    })
    .await
}

async fn install(
    root: &Path,
    cancelled: &Arc<RwLock<HashSet<String>>>,
    progress: impl Fn(u64, u64),
) -> Result<(), String> {
    let installed = root.join(ID);
    if installed.is_dir() {
        return Ok(());
    }
    let stage = root.join(format!("{ID}.part"));
    let assets = files();
    let total = assets.iter().map(|asset| asset.1).sum();
    let mut done = 0;
    for (name, size, hash) in assets {
        if cancelled.read().map_err(|e| e.to_string())?.contains(ID) {
            return Err("Download paused. Resume to continue.".into());
        }
        let path = stage.join(name);
        tokio::fs::create_dir_all(path.parent().unwrap())
            .await
            .map_err(|e| e.to_string())?;
        download_to_file(
            |n, _| progress(done + n, total),
            ID,
            &format!("{BASE}/{name}"),
            size,
            hash,
            &path,
            cancelled,
        )
        .await?;
        done += size;
        progress(done, total);
    }
    tokio::fs::rename(stage, installed)
        .await
        .map_err(|e| e.to_string())
}

#[derive(Clone)]
pub struct Engine {
    helper: PathBuf,
    directory: PathBuf,
}

impl Engine {
    pub async fn start(app: &AppHandle) -> Result<Self> {
        if !supported() {
            bail!("Fluid Speech Pro requires Apple Silicon and macOS 15 or later.");
        }
        let directory = user_model_dir(app).map_err(anyhow::Error::msg)?.join(ID);
        if !directory.is_dir() {
            bail!("Fluid Speech Pro is not installed. Download it in Voice settings.");
        }
        let model = directory.clone();
        tokio::task::spawn_blocking(move || {
            for (name, size, hash) in files() {
                crate::downloads::verify_model_file(&model.join(name), ID, size, hash)?;
            }
            Ok::<(), String>(())
        })
        .await?
        .map_err(anyhow::Error::msg)?;
        let executable = std::env::current_exe()?;
        let helper = executable.with_file_name("quill-fluid");
        if !helper.is_file() {
            bail!("The Fluid Speech Pro helper is missing from this build.");
        }
        Ok(Self { helper, directory })
    }

    pub async fn transcribe(&self, samples: &[f32]) -> Result<AsrPass> {
        let start = Instant::now();
        let text = tokio::time::timeout(
            Duration::from_secs(180),
            recognize(&self.helper, &self.directory, samples),
        )
        .await
        .context("Fluid Speech Pro timed out")??;
        Ok(AsrPass {
            words: crate::transcription::synthetic_words(&text, samples.len()),
            text,
            latency_ms: start.elapsed().as_millis(),
            timings_synthetic: true,
        })
    }
}

async fn recognize(helper: &Path, directory: &Path, samples: &[f32]) -> Result<String> {
    let mut child = tokio::process::Command::new(helper)
        .arg(directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context("Starting Fluid Speech Pro")?;
    let mut input = child.stdin.take().context("Opening Fluid audio pipe")?;
    for block in samples.chunks(8192) {
        let bytes: Vec<u8> = block
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect();
        input.write_all(&bytes).await?;
    }
    drop(input);
    let output = child.wait_with_output().await?;
    if !output.status.success() {
        bail!(
            "Fluid Speech Pro could not transcribe. Check the installed model in Voice settings."
        );
    }
    Ok(String::from_utf8(output.stdout)?.trim().to_owned())
}

#[cfg(all(test, target_os = "macos", target_arch = "aarch64"))]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a disposable model directory, the built helper and a synthetic WAV"]
    async fn install_and_recognize_short_clip() {
        let root = PathBuf::from(std::env::var_os("QUILL_FLUID_TEST_ROOT").unwrap());
        assert!(!root.join(ID).exists());
        install(&root, &Default::default(), |_, _| {})
            .await
            .unwrap();
        let model = root.join(ID);
        for (name, size, hash) in files() {
            crate::downloads::verify_model_file(&model.join(name), ID, size, hash).unwrap();
        }
        let helper = PathBuf::from(std::env::var_os("QUILL_FLUID_TEST_HELPER").unwrap());
        let reader =
            hound::WavReader::open(std::env::var_os("QUILL_FLUID_TEST_WAV").unwrap()).unwrap();
        let samples: Vec<_> = reader
            .into_samples::<i16>()
            .map(|v| f32::from(v.unwrap()) / 32768.)
            .collect();
        assert!(samples.len() < 16_000);
        assert_eq!(
            recognize(&helper, &model, &samples)
                .await
                .unwrap()
                .trim_end_matches('.'),
            "Thursday"
        );
    }
}
