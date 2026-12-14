use super::{native, SttEngine};
use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::TempPath;
use tokio::io::AsyncWriteExt;

type Error = Box<dyn std::error::Error + Send + Sync>;
const MAX_ARCHIVE: u64 = 64 * 1024 * 1024;
const MAX_EXPANDED: u64 = 256 * 1024 * 1024;

pub(super) struct Model {
    pub filename: String,
    pub url: String,
    pub sha: String,
    pub bytes: u64,
}
impl Model {
    pub fn pinned(id: &str, bytes: u64) -> Option<Self> {
        let (stem, rev, sha) = match id {
            "gigaam-v4" => (
                "gigaam-v4-e2e-rnnt",
                "442d9ac7b0e71f6db48ad8021600a51bf48509c8",
                "debd6179b9948beba5c60c0944285e577f732610dd50dee1233884e4b46e3e29",
            ),
            "parakeet-tdt-v3" => (
                "parakeet-tdt-0.6b-v3",
                "85ac09ea12fc4b1112fa76810059364bc6adc9de",
                "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
            ),
            "whisper-large-v3-turbo" => (
                "whisper-large-v3-turbo",
                "18ada752005f5fddef499256f9a458d0b37a203a",
                "257aa7ec9121c22c167d5e2c49e3e76b4ba0e6e27ebc13074eba0a80f8190220",
            ),
            "whisper-small" => (
                "whisper-small",
                "c0214bd34be9296695486f838e0142f900803159",
                "9b9c8811bbcc82a7766f0fb0925614bdacb0923b2cc630daeac17108b655b860",
            ),
            _ => return None,
        };
        let filename = format!("{stem}-Q8_0.gguf");
        let base = std::env::var("CALLEGA_STT_MODEL_BASE_URL").unwrap_or_else(|_| {
            format!("https://huggingface.co/handy-computer/{stem}-gguf/resolve/{rev}")
        });
        Some(Self {
            url: format!("{}/{filename}", base.trim_end_matches('/')),
            filename,
            sha: sha.into(),
            bytes,
        })
    }
}

// SHA-256 digests from the v0.6.0 GitHub release assets. Mirrors
// change the source URL, never the trusted digest of executable code.
pub(super) fn runtime() -> Result<(String, String), Error> {
    let (platform, sha) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => (
            "windows-x86_64-cpu-vulkan",
            "d30604227513b5b6545544940806379b5d4e2349efd47265d4db6611cdab453f",
        ),
        ("linux", "x86_64") => (
            "linux-x86_64-cpu-vulkan",
            "6c5825c73f98f7413c66450fabb31e9c3213434f9491356aa78e09ea8964da6d",
        ),
        ("linux", "aarch64") => (
            "linux-aarch64-cpu-vulkan",
            "22f68478b923c78cb3a9bd2e7a014dc3f978397db81cffc379d47c53299184f4",
        ),
        ("macos", "aarch64") => (
            "macos-arm64-metal",
            "fd0449374270bf29e38669dbb503d9ab646b0ee6f04a6fff208f2e76c41bde2a",
        ),
        ("macos", "x86_64") => (
            "macos-x86_64-cpu",
            "0b5382a82b973c6d2bed58a6fb309af0eb863fc3296a220d5f548dc2c7c3967f",
        ),
        _ => return Err("unsupported platform for transcribe.cpp 0.6.0".into()),
    };
    const RELEASE: &str =
        "https://github.com/handy-computer/transcribe.cpp/releases/download/v0.6.0";
    let url = std::env::var("CALLEGA_STT_RUNTIME_URL")
        .unwrap_or_else(|_| format!("{RELEASE}/transcribe-native-0.6.0-{platform}.tar.gz"));
    Ok((url, sha.into()))
}

async fn stream(
    client: &reqwest::Client,
    url: &str,
    dir: &Path,
    sha: &str,
    expected: Option<u64>,
    progress: impl Fn(u64, u64),
) -> Result<TempPath, Error> {
    // Redirects from the model host may contain signed credentials. Never
    // expose their URLs in errors returned to catalog readers.
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(reqwest::Error::without_url)?;
    let limit = expected.unwrap_or(MAX_ARCHIVE);
    let total = expected.or(response.content_length()).unwrap_or(0);
    if total > limit {
        return Err("STT archive too large".into());
    }
    let (out, path) = tempfile::Builder::new()
        .suffix(".part")
        .tempfile_in(dir)?
        .into_parts();
    let mut out = tokio::fs::File::from_std(out);
    let mut hash = Sha256::new();
    let mut count = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(reqwest::Error::without_url)?
    {
        count += chunk.len() as u64;
        if count > limit {
            return Err("STT download exceeds expected size".into());
        }
        hash.update(&chunk);
        out.write_all(&chunk).await?;
        progress(count, total);
    }
    out.flush().await?;
    out.sync_all().await?;
    drop(out);
    if format!("{:x}", hash.finalize()) != sha {
        return Err("STT SHA-256 mismatch".into());
    }
    if expected.is_some_and(|n| n != count) {
        return Err("STT file size mismatch".into());
    }
    Ok(path)
}

pub(super) fn unpack(root: &Path, archive: &Path) -> Result<(), Error> {
    let stage = tempfile::tempdir_in(root)?;
    let mut tar = tar::Archive::new(GzDecoder::new(fs::File::open(archive)?));
    let mut remaining = MAX_EXPANDED;
    for entry in tar.entries()? {
        let mut entry = entry?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let name = entry.path_bytes();
        let name = std::str::from_utf8(&name)?;
        if name.contains(['\\', ':']) || name.split('/').any(|s| matches!(s, "" | "." | "..")) {
            return Err("unsafe STT archive path".into());
        }
        let Some((_, file)) = name.split_once('/') else {
            continue;
        };
        // The archive also contains nested licenses. Preserve these as flat,
        // unambiguous names, and never pass a path supplied by tar to unpack().
        let filename = file.replace('/', "_");
        remaining = remaining
            .checked_sub(entry.size())
            .ok_or("expanded STT archive too large")?;
        let mut out = fs::File::create_new(stage.path().join(filename))?;
        io::copy(&mut entry, &mut out)?;
    }
    if !stage.path().join(native::LIBRARY).is_file() {
        return Err("missing transcribe.cpp library".into());
    }
    let dest = root.join("runtime");
    let old = tempfile::tempdir_in(root)?;
    let backup = old.path().join("previous");
    if dest.exists() {
        fs::rename(&dest, &backup)?;
    }
    if let Err(e) = fs::rename(stage.path(), &dest) {
        if backup.exists() && fs::rename(&backup, &dest).is_err() {
            let _ = old.keep();
        }
        return Err(e.into());
    }
    Ok(())
}

impl SttEngine {
    pub(super) async fn provision(&self, model: &Model, path: PathBuf) -> Result<(), Error> {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .read_timeout(Duration::from_secs(90))
            .build()?;
        tokio::fs::create_dir_all(self.root.join("models")).await?;
        if !self.runtime_ready() {
            let (url, sha) = self.runtime_source()?;
            let archive = stream(&client, &url, &self.root, &sha, None, |bytes, total| {
                self.progress().runtime_pct = super::percent(bytes, total)
            })
            .await?;
            let root = self.root.clone();
            tokio::task::spawn_blocking(move || unpack(&root, &archive)).await??;
        }
        if !self.has_model(model) {
            let part = stream(
                &client,
                &model.url,
                &self.root.join("models"),
                &model.sha,
                Some(model.bytes),
                |bytes, _| self.progress().bytes = bytes,
            )
            .await?;
            part.persist(path)?;
        }
        Ok(())
    }
}
