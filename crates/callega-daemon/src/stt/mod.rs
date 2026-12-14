//! Native STT lifecycle. Progress reads never wait on the inference mutex.
mod download;
mod native;
#[cfg(test)]
mod tests;
mod wav;

use crate::{db::Database, services::ServiceError};
use callega_protocol::{SttConfig, SttMode, SttModelCatalog};
use download::Model;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Default)]
struct Progress {
    installing: Option<String>,
    loading: bool,
    runtime_pct: u8,
    bytes: u64,
    active: Option<(String, Option<String>)>,
    failure: Option<(String, String)>,
}

pub struct SttEngine {
    db: Arc<Database>,
    root: PathBuf,
    progress: Mutex<Progress>,
    mutation: Arc<tokio::sync::Mutex<()>>,
    // Queue before decoding or allocating blocking workers. At most one decoded
    // buffer is retained while the native session is busy. The FFI mutex is
    // still the process-wide authority over transcribe.cpp.
    queue: Arc<tokio::sync::Mutex<()>>,
    #[cfg(test)]
    fixture: std::sync::OnceLock<tests::Fixture>,
}

#[derive(Debug, thiserror::Error)]
pub enum SttError {
    #[error("{0}")]
    Invalid(&'static str),
    #[error("{0}")]
    Backend(String),
}

fn percent(bytes: u64, total: u64) -> u8 {
    if total == 0 {
        0
    } else {
        (bytes.saturating_mul(100) / total).min(99) as u8
    }
}

impl SttEngine {
    pub(crate) fn new(db: Arc<Database>, data_dir: &Path) -> Self {
        Self {
            db,
            root: data_dir.join("stt"),
            progress: Mutex::default(),
            mutation: Arc::default(),
            queue: Arc::default(),
            #[cfg(test)]
            fixture: Default::default(),
        }
    }
    fn progress(&self) -> MutexGuard<'_, Progress> {
        self.progress.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn model(&self, id: &str, bytes: u64) -> Option<Model> {
        #[cfg(test)]
        if let Some(f) = self.fixture.get() {
            return f.model(id);
        }
        Model::pinned(id, bytes)
    }
    fn runtime_source(&self) -> Result<(String, String), Box<dyn std::error::Error + Send + Sync>> {
        #[cfg(test)]
        if let Some(f) = self.fixture.get() {
            return Ok(f.runtime.clone());
        }
        download::runtime()
    }
    fn lookup(&self, id: &str) -> Result<Model, ServiceError> {
        SttModelCatalog::local(&SttConfig::default())
            .models
            .into_iter()
            .find(|m| m.id == id)
            .and_then(|m| self.model(id, m.total_bytes))
            .ok_or(ServiceError::UnknownModel)
    }
    fn runtime_ready(&self) -> bool {
        self.root.join("runtime").join(native::LIBRARY).is_file()
    }
    fn path(&self, model: &Model) -> PathBuf {
        self.root.join("models").join(&model.filename)
    }
    fn has_model(&self, model: &Model) -> bool {
        self.path(model)
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == model.bytes)
    }
    pub fn installed(&self, id: &str) -> bool {
        self.runtime_ready() && self.lookup(id).is_ok_and(|m| self.has_model(&m))
    }
    pub fn catalog(&self, stt: &SttConfig) -> SttModelCatalog {
        let mut catalog = SttModelCatalog::local(stt);
        let p = self.progress();
        catalog.runtime_ready = self.runtime_ready();
        catalog.runtime_downloading = p.installing.is_some() && !catalog.runtime_ready;
        catalog.runtime_progress_pct = if catalog.runtime_ready {
            100
        } else {
            p.runtime_pct
        };
        let mut available = false;
        for m in &mut catalog.models {
            let Some(spec) = self.model(&m.id, m.total_bytes) else {
                continue;
            };
            m.total_bytes = spec.bytes;
            m.installed = self.has_model(&spec);
            m.downloading = p.installing.as_ref() == Some(&m.id) && !m.installed;
            if m.installed {
                m.downloaded_bytes = m.total_bytes;
                m.download_progress_pct = 100;
                available |= m.id == catalog.selected_model_id;
            } else if m.downloading {
                m.downloaded_bytes = p.bytes;
                m.download_progress_pct = percent(p.bytes, m.total_bytes);
            }
            if let Some((id, error)) = &p.failure {
                if *id == m.id {
                    m.error = Some(error.clone());
                }
            }
        }
        if let Some((id, backend)) = &p.active {
            if available && *id == catalog.selected_model_id {
                catalog.active_backend = backend.clone();
            }
        }
        catalog.engine_error = p.failure.as_ref().map(|(_, e)| e.clone());
        catalog.engine_state = if p.loading {
            "loading"
        } else if p.installing.is_some() {
            "downloading"
        } else if p.failure.is_some() {
            "error"
        } else if available && catalog.runtime_ready {
            "ready"
        } else {
            "not_installed"
        }
        .into();
        catalog
    }
    fn save_selection(&self, id: &str) -> Result<(), ServiceError> {
        let mut cfg = self.db.get_service_config()?;
        cfg.stt.mode = SttMode::LocalOneClick;
        cfg.stt.model = Some(id.into());
        cfg.stt.language_omitted_for_gigaam = true;
        self.db.save_service_config(&cfg)?;
        Ok(())
    }
    /// A selection without an installed model only saves the user's choice.
    /// One install at a time prevents a late download from superseding a selection.
    pub fn start(self: &Arc<Self>, id: &str, download: bool) -> Result<(), ServiceError> {
        let spec = self.lookup(id)?;
        let mut p = self.progress();
        if p.installing.as_deref() == Some(id) {
            return Ok(());
        }
        let permit = self
            .mutation
            .clone()
            .try_lock_owned()
            .map_err(|_| ServiceError::SttBusy)?;
        let installed = self.runtime_ready() && self.has_model(&spec);
        p.failure = None;
        if !download || installed {
            self.save_selection(id)?;
            if !installed || p.active.as_ref().is_some_and(|(active, _)| active == id) {
                return Ok(());
            }
        }
        p.installing = Some(id.to_owned());
        p.loading = installed;
        p.bytes = 0;
        p.runtime_pct = 0;
        drop(p);
        let engine = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            let result = async {
                if !installed {
                    engine
                        .provision(&spec, engine.path(&spec))
                        .await
                        .map_err(|e| e.to_string())?;
                    engine.save_selection(&id).map_err(|e| e.to_string())?;
                    engine.progress().loading = true;
                }
                engine.process(None, &id).await.map_err(|e| e.to_string())
            }
            .await;
            let mut p = engine.progress();
            if let Err(e) = result {
                p.failure = Some((id, e));
            }
            p.installing = None;
            p.loading = false;
            drop(permit);
        });
        Ok(())
    }
    pub async fn delete(self: &Arc<Self>, id: &str) -> Result<(), ServiceError> {
        let path = self.path(&self.lookup(id)?);
        let permit = self
            .mutation
            .clone()
            .try_lock_owned()
            .map_err(|_| ServiceError::SttBusy)?;
        let engine = self.clone();
        let id = id.to_owned();
        let turn = self.queue.clone().lock_owned().await;
        tokio::task::spawn_blocking(move || {
            let _turn = turn;
            let _permit = permit;
            native::delete(&path).map_err(ServiceError::Native)?;
            let mut p = engine.progress();
            if p.active.as_ref().is_some_and(|(active, _)| *active == id) {
                p.active = None;
            }
            if p.failure.as_ref().is_some_and(|(failed, _)| *failed == id) {
                p.failure = None;
            }
            Ok(())
        })
        .await
        .map_err(|e| ServiceError::Native(e.to_string()))?
    }
    pub async fn transcribe_wav(
        self: &Arc<Self>,
        wav: &[u8],
        id: &str,
    ) -> Result<String, SttError> {
        self.process(Some(wav), id).await
    }
    async fn process(self: &Arc<Self>, audio: Option<&[u8]>, id: &str) -> Result<String, SttError> {
        let model = self
            .lookup(id)
            .map_err(|_| SttError::Invalid("unknown local STT model"))?;
        let engine = self.clone();
        let id = id.to_owned();
        let turn = self.queue.clone().lock_owned().await;
        let audio = audio.map(<[u8]>::to_vec);
        tokio::task::spawn_blocking(move || {
            let _turn = turn;
            let pcm = audio
                .as_deref()
                .map(wav::decode)
                .transpose()
                .map_err(SttError::Invalid)?;
            if !engine.has_model(&model) {
                return Err(SttError::Backend("STT model not installed".into()));
            }
            let result = native::infer(
                &engine.root.join("runtime"),
                &engine.path(&model),
                pcm.as_deref(),
            );
            let mut p = engine.progress();
            match result {
                Ok((text, backend)) => {
                    p.active = Some((id.clone(), backend));
                    if p.failure.as_ref().is_some_and(|(failed, _)| *failed == id) {
                        p.failure = None;
                    }
                    Ok(text)
                }
                Err(err) => {
                    p.active = None;
                    p.failure = Some((id, err.clone()));
                    Err(SttError::Backend(err))
                }
            }
        })
        .await
        .map_err(|e| SttError::Backend(e.to_string()))?
    }
}
