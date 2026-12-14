//! **CE Sandbox Enforcement (Fail-Closed)** — принудительная изоляция профилей
//! и дочерних worker-процессов Callega Engine (CE).
//!
//! Ключевые инварианты (см. `docs/UX_AND_ARCH_AUDIT.md`):
//! * Дефолтная папка профилей: `%LOCALAPPDATA%/Callega/bots/<bot_id>/` (или `$CALLEGA_DATA_DIR/bots/<bot_id>/`).
//! * Генерация `bot.yaml`, `instructions.md`, `tools.json` только внутри проверенной директории профиля.
//! * Строгая валидация путей: запрет `..`, UNC (`\\`, `//`), NUL, drive-escape и symlink-escape через `canonicalize()`.
//! * При спавне дочернего процесса: `env_clear()` + жёсткий allowlist безопасных системных переменных
//!   (без секретов, ключей, `HOME`/`USERPROFILE`/`HERMES_*`), `current_dir` = только директория профиля/сессии.
//! * **Fail-closed**: встроенный CE-бот (`BotMode::CallegaBuiltIn`) отказывается запускаться,
//!   если `SandboxPolicy` нарушает политику изоляции (`allow_host_fs`, `allow_shell`,
//!   `!isolated_to_config_dir` или запрещённые инструменты вне allowlist).

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use callega_protocol::{BotMode, BotProfile, SandboxPolicy, DEFAULT_SANDBOX_TOOLS};
use serde::{Deserialize, Serialize};
use tokio::process::Command;

/// Базовые безопасные переменные окружения, необходимые для запуска Python/Chromium на Windows/POSIX.
const SAFE_SYSTEM_ENV_KEYS: &[&str] = &[
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "PATHEXT",
    "COMSPEC",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "LANG",
    "LC_ALL",
];

/// Запрещённые подстроки в именах переменных окружения (defense-in-depth).
const FORBIDDEN_ENV_FRAGMENTS: &[&str] = &[
    "SECRET",
    "TOKEN",
    "PASSWORD",
    "PASSWD",
    "PRIVATE_KEY",
    "API_KEY",
    "ACCESS_KEY",
    "CREDENTIAL",
    "COOKIE",
    "SESSION_KEY",
    "AWS_",
    "GITHUB_",
    "GITLAB_",
    "SSH_",
    "OPENAI_",
    "ANTHROPIC_",
    "GOOGLE_",
    "HERMES_",
];

/// Префиксы/имена инструментов, безусловно запрещённых в CE Sandbox.
const FORBIDDEN_TOOL_PREFIXES: &[&str] = &[
    "fs.",
    "file.",
    "files.",
    "filesystem.",
    "read_file",
    "write_file",
    "patch",
    "delete_file",
    "list_dir",
    "search_files",
    "shell.",
    "terminal",
    "exec",
    "bash",
    "sh",
    "cmd",
    "powershell",
    "pwsh",
    "subprocess",
    "process.",
    "os.",
    "system.",
    "run_command",
    "http_fetch",
    "*",
];

const DEFAULT_CE_STYLE_GUARD: &str = "Ограничения CE Sandbox: у тебя нет доступа к файлам хоста, терминалу или внешним секретам. Отвечай коротко, естественной устной речью для голосовой озвучки: максимум 1-2 предложения, без списков, звёздочек, ссылок и markdown-разметки.";

/// Ошибки CE Sandbox (fail-closed).
#[derive(Debug, thiserror::Error)]
pub enum SandboxError {
    #[error("invalid bot_id for CE Sandbox: {0:?}")]
    InvalidBotId(String),
    #[error("path traversal or escape rejected by CE Sandbox: {0}")]
    PathEscape(String),
    #[error("CE Sandbox fail-closed policy violation: {0}")]
    PolicyViolation(String),
    #[error("sandbox io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("sandbox serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Результат проверки политики песочницы для профиля.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxVerification {
    pub bot_id: String,
    pub enforced: bool,
    pub strict: bool,
    pub allowed_tools: Vec<String>,
    pub reason: String,
}

/// Провижиненная директория профиля бота (`bots/<bot_id>/`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvisionedProfile {
    pub profile_dir: PathBuf,
    pub bot_yaml: PathBuf,
    pub instructions_md: PathBuf,
    pub tools_json: PathBuf,
    pub verification: SandboxVerification,
}

/// Менеджер CE Sandbox, привязанный к корневой директории данных Callega.
#[derive(Debug, Clone)]
pub struct CeSandbox {
    data_root: PathBuf,
    bots_root: PathBuf,
    meetings_root: PathBuf,
}

impl CeSandbox {
    /// Вычисляет корневую директорию данных (`CALLEGA_DATA_DIR` или `%LOCALAPPDATA%/Callega`).
    pub fn resolve_default_data_dir() -> PathBuf {
        if let Ok(custom) = std::env::var("CALLEGA_DATA_DIR") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("Callega");
            }
        }
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("callega");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join(".local").join("share").join("callega");
            }
        }
        std::env::temp_dir().join("callega-data")
    }

    /// Создаёт менеджер CE Sandbox поверх указанной корневой директории и создаёт поддиректории `bots/` и `meetings/`.
    pub fn new(data_dir: impl AsRef<Path>) -> Result<Self, SandboxError> {
        std::fs::create_dir_all(data_dir.as_ref())?;
        let data_root = std::fs::canonicalize(data_dir.as_ref())?;
        let bots_root = data_root.join("bots");
        let meetings_root = data_root.join("meetings");
        std::fs::create_dir_all(&bots_root)?;
        std::fs::create_dir_all(&meetings_root)?;
        let bots_root = Self::validate_path_within(&data_root, &bots_root)?;
        let meetings_root = Self::validate_path_within(&data_root, &meetings_root)?;
        Ok(Self {
            data_root,
            bots_root,
            meetings_root,
        })
    }

    pub fn data_root(&self) -> &Path {
        &self.data_root
    }

    pub fn bots_root(&self) -> &Path {
        &self.bots_root
    }

    pub fn meetings_root(&self) -> &Path {
        &self.meetings_root
    }

    /// Валидирует идентификатор бота/сессии (строго `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`).
    pub fn validate_id(id: &str) -> Result<&str, SandboxError> {
        let trimmed = id.trim();
        if trimmed.is_empty() || trimmed.len() > 64 {
            return Err(SandboxError::InvalidBotId(id.to_string()));
        }
        let bytes = trimmed.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() {
            return Err(SandboxError::InvalidBotId(id.to_string()));
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
        {
            return Err(SandboxError::InvalidBotId(id.to_string()));
        }
        Ok(trimmed)
    }

    /// Fail-closed проверка политики песочницы профиля.
    /// Для `BotMode::CallegaBuiltIn` любое ослабление политики приводит к отказу запуска.
    pub fn verify_profile_policy(&self, profile: &BotProfile) -> Result<SandboxVerification, SandboxError> {
        Self::validate_id(&profile.id)?;
        let policy = &profile.sandbox;

        match profile.mode {
            BotMode::CallegaBuiltIn => {
                Self::enforce_strict_policy(policy)?;
                Ok(SandboxVerification {
                    bot_id: profile.id.clone(),
                    enforced: true,
                    strict: true,
                    allowed_tools: policy.allowed_tools.clone(),
                    reason: "CE Sandbox strict isolation verified (fail-closed)".to_string(),
                })
            }
            BotMode::HermesConnected => {
                // Внешний агент Hermes работает за пределами CE Sandbox, но его профиль
                // конфигурации и спавн WebRTC-воркера всё равно проходят проверку путей и env.
                Ok(SandboxVerification {
                    bot_id: profile.id.clone(),
                    enforced: false,
                    strict: policy.is_strict(),
                    allowed_tools: policy.allowed_tools.clone(),
                    reason: "External Hermes-connected agent: CE Sandbox does not wrap external agent host tools".to_string(),
                })
            }
        }
    }

    /// Строгая проверка `SandboxPolicy` (fail-closed для встроенного CE-бота).
    pub fn enforce_strict_policy(policy: &SandboxPolicy) -> Result<(), SandboxError> {
        if !policy.isolated_to_config_dir {
            return Err(SandboxError::PolicyViolation(
                "isolated_to_config_dir must be true for Callega Built-In CE bot".to_string(),
            ));
        }
        if policy.allow_host_fs {
            return Err(SandboxError::PolicyViolation(
                "allow_host_fs must be false for Callega Built-In CE bot".to_string(),
            ));
        }
        if policy.allow_shell {
            return Err(SandboxError::PolicyViolation(
                "allow_shell must be false for Callega Built-In CE bot".to_string(),
            ));
        }
        if policy.allowed_tools.is_empty() {
            return Err(SandboxError::PolicyViolation(
                "allowed_tools must not be empty".to_string(),
            ));
        }
        for tool in &policy.allowed_tools {
            let low = tool.trim().to_ascii_lowercase();
            if low.is_empty() {
                return Err(SandboxError::PolicyViolation(
                    "empty tool name in allowed_tools".to_string(),
                ));
            }
            if FORBIDDEN_TOOL_PREFIXES
                .iter()
                .any(|p| low == *p || low.starts_with(p))
            {
                return Err(SandboxError::PolicyViolation(format!(
                    "forbidden tool {tool:?} rejected by CE Sandbox"
                )));
            }
            if !DEFAULT_SANDBOX_TOOLS.iter().any(|allowed| *allowed == low) {
                return Err(SandboxError::PolicyViolation(format!(
                    "tool {tool:?} is outside CE Sandbox allowlist {DEFAULT_SANDBOX_TOOLS:?}"
                )));
            }
        }
        Ok(())
    }

    /// Проверяет, что путь `candidate` находится строго внутри `allowed_root`
    /// (без traversal `..`, NUL, UNC, symlinks наружу и без выхода за пределы корня).
    pub fn validate_path_within(
        allowed_root: &Path,
        candidate: impl AsRef<Path>,
    ) -> Result<PathBuf, SandboxError> {
        let candidate = candidate.as_ref();
        let raw = candidate.to_string_lossy();
        if raw.trim().is_empty() || raw.contains('\0') {
            return Err(SandboxError::PathEscape(
                "empty path or NUL byte".to_string(),
            ));
        }
        if is_unc_network_path(&raw) {
            return Err(SandboxError::PathEscape(format!(
                "UNC/network path forbidden: {raw}"
            )));
        }
        // Запрещаем явный parent traversal в любом сегменте до резолва.
        for comp in candidate.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(SandboxError::PathEscape(format!(
                    "parent directory traversal '..' forbidden: {raw}"
                )));
            }
        }

        let canonical_root = std::fs::canonicalize(allowed_root)?;
        let target = if candidate.is_absolute() {
            candidate.to_path_buf()
        } else {
            canonical_root.join(candidate)
        };

        // Если путь существует, канонизируем целиком; если ещё нет — канонизируем ближайшего существующего родителя.
        let resolved = if target.exists() {
            std::fs::canonicalize(&target)?
        } else {
            let mut existing = target.as_path();
            let mut tail_parts: Vec<&std::ffi::OsStr> = Vec::new();
            while !existing.exists() {
                let name = existing.file_name().ok_or_else(|| {
                    SandboxError::PathEscape(format!("cannot resolve path root: {raw}"))
                })?;
                tail_parts.push(name);
                existing = existing.parent().ok_or_else(|| {
                    SandboxError::PathEscape(format!("cannot resolve path parent: {raw}"))
                })?;
            }
            let mut canon = std::fs::canonicalize(existing)?;
            for part in tail_parts.into_iter().rev() {
                canon.push(part);
            }
            canon
        };

        if !resolved.starts_with(&canonical_root) {
            return Err(SandboxError::PathEscape(format!(
                "resolved path {} escapes sandbox root {}",
                resolved.display(),
                canonical_root.display()
            )));
        }
        Ok(resolved)
    }

    /// Создаёт и наполняет изолированную директорию профиля `bots/<bot_id>/`
    /// файлами `bot.yaml`, `instructions.md`, `tools.json`.
    pub fn provision_profile(&self, profile: &BotProfile) -> Result<ProvisionedProfile, SandboxError> {
        let verification = self.verify_profile_policy(profile)?;
        let _ = Self::validate_path_within(&self.data_root, &self.bots_root)?;
        let profile_dir = Self::validate_path_within(&self.bots_root, &profile.id)?;
        std::fs::create_dir_all(&profile_dir)?;
        let profile_dir = Self::validate_path_within(&self.bots_root, &profile_dir)?;
        let _ = Self::validate_path_within(&self.data_root, &profile_dir)?;

        let bot_yaml = Self::validate_path_within(&profile_dir, "bot.yaml")?;
        let instructions_md = Self::validate_path_within(&profile_dir, "instructions.md")?;
        let tools_json = Self::validate_path_within(&profile_dir, "tools.json")?;

        let yaml_content = render_bot_yaml(profile);
        std::fs::write(&bot_yaml, yaml_content)?;

        let instructions_content = if profile.instructions.trim().is_empty() {
            format!("# {}

{}
", profile.display_name, DEFAULT_CE_STYLE_GUARD)
        } else {
            format!(
                "# {}

{}

---
{}
",
                profile.display_name,
                profile.instructions.trim(),
                DEFAULT_CE_STYLE_GUARD
            )
        };
        std::fs::write(&instructions_md, instructions_content)?;

        let tools_payload = serde_json::json!({
            "bot_id": profile.id,
            "mode": profile.mode,
            "isolated_to_config_dir": profile.sandbox.isolated_to_config_dir,
            "allow_host_fs": profile.sandbox.allow_host_fs,
            "allow_shell": profile.sandbox.allow_shell,
            "allowed_tools": profile.sandbox.allowed_tools,
        });
        std::fs::write(&tools_json, serde_json::to_string_pretty(&tools_payload)?)?;

        Ok(ProvisionedProfile {
            profile_dir,
            bot_yaml,
            instructions_md,
            tools_json,
            verification,
        })
    }

    /// Создаёт изолированную директорию артефактов для встречи `meetings/<meeting_id>/`
    /// с проверкой containment `meetings/<meeting_id>` и `tmp` внутри канонического `data_root`.
    pub fn prepare_meeting_dir(&self, meeting_id: &str) -> Result<PathBuf, SandboxError> {
        Self::validate_id(meeting_id)?;
        let _ = Self::validate_path_within(&self.data_root, &self.meetings_root)?;
        let dir = Self::validate_path_within(&self.meetings_root, meeting_id)?;
        let tmp_dir = dir.join("tmp");
        std::fs::create_dir_all(&tmp_dir)?;
        let canon_dir = Self::validate_path_within(&self.meetings_root, &dir)?;
        let _ = Self::validate_path_within(&self.data_root, &canon_dir)?;
        let canon_tmp = Self::validate_path_within(&canon_dir, "tmp")?;
        let _ = Self::validate_path_within(&self.data_root, &canon_tmp)?;
        Ok(canon_dir)
    }

    /// Собирает очищенный allowlist-словарь переменных окружения для worker-процесса.
    pub fn build_sanitized_env(
        &self,
        profile: &BotProfile,
        profile_dir: &Path,
        session_dir: &Path,
    ) -> Result<BTreeMap<String, String>, SandboxError> {
        let _ = self.verify_profile_policy(profile)?;
        let _ = Self::validate_path_within(&self.data_root, &self.bots_root)?;
        let _ = Self::validate_path_within(&self.data_root, &self.meetings_root)?;
        let canon_profile = Self::validate_path_within(&self.bots_root, profile_dir)?;
        let _ = Self::validate_path_within(&self.data_root, &canon_profile)?;
        let canon_session = Self::validate_path_within(&self.meetings_root, session_dir)?;
        let _ = Self::validate_path_within(&self.data_root, &canon_session)?;
        let raw_tmp = canon_session.join("tmp");
        std::fs::create_dir_all(&raw_tmp)?;
        let isolated_tmp = Self::validate_path_within(&canon_session, "tmp")?;
        let _ = Self::validate_path_within(&self.data_root, &isolated_tmp)?;

        let mut env = BTreeMap::new();
        for key in SAFE_SYSTEM_ENV_KEYS {
            if let Ok(val) = std::env::var(key) {
                if !is_forbidden_env_key(key) {
                    env.insert((*key).to_string(), val);
                }
            }
        }
        // Изолированные временные пути и метаданные песочницы.
        let raw_tmp_str = isolated_tmp.to_string_lossy().to_string();
        let tmp_str = raw_tmp_str
            .strip_prefix(r"\\?\")
            .unwrap_or(&raw_tmp_str)
            .to_string();
        env.insert("TEMP".to_string(), tmp_str.clone());
        env.insert("TMP".to_string(), tmp_str);
        env.insert("PYTHONUTF8".to_string(), "1".to_string());
        env.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());
        env.insert("NO_PROXY".to_string(), "127.0.0.1,localhost".to_string());
        // Playwright browser binaries path (read-only runtime dependency; HOME/USERPROFILE stay stripped).
        if let Ok(pw_path) = std::env::var("PLAYWRIGHT_BROWSERS_PATH") {
            let trimmed = pw_path.trim();
            if !trimmed.is_empty() {
                env.insert("PLAYWRIGHT_BROWSERS_PATH".to_string(), trimmed.to_string());
            }
        } else if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app.trim()).join("ms-playwright");
            if candidate.is_dir() {
                env.insert(
                    "PLAYWRIGHT_BROWSERS_PATH".to_string(),
                    candidate.to_string_lossy().to_string(),
                );
            }
        }
        if let Ok(chrome_exe) = std::env::var("CALLEGA_CHROMIUM_EXECUTABLE") {
            let trimmed = chrome_exe.trim();
            if !trimmed.is_empty() {
                env.insert("CALLEGA_CHROMIUM_EXECUTABLE".to_string(), trimmed.to_string());
            }
        }
        env.insert("CALLEGA_BOT_ID".to_string(), profile.id.clone());
        env.insert(
            "CALLEGA_BOT_PROFILE_DIR".to_string(),
            canon_profile.to_string_lossy().to_string(),
        );
        env.insert(
            "CALLEGA_SESSION_DIR".to_string(),
            canon_session.to_string_lossy().to_string(),
        );
        env.insert(
            "CALLEGA_SANDBOX_ENFORCED".to_string(),
            if profile.mode == BotMode::CallegaBuiltIn {
                "1"
            } else {
                "0"
            }
            .to_string(),
        );
        Ok(env)
    }

    /// Применяет песочницу к `tokio::process::Command`: `env_clear()`, allowlist env и `current_dir`.
    pub fn apply_to_command(
        &self,
        cmd: &mut Command,
        profile: &BotProfile,
        profile_dir: &Path,
        session_dir: &Path,
    ) -> Result<(), SandboxError> {
        let env = self.build_sanitized_env(profile, profile_dir, session_dir)?;
        let cwd = Self::validate_path_within(&self.meetings_root, session_dir)?;
        cmd.env_clear();
        cmd.envs(env);
        cmd.current_dir(cwd);
        Ok(())
    }
}

/// Отличает сетевые UNC-пути (`\\server\share`, `\\?\UNC\...`, `//server/share`)
/// от стандартного локального Windows verbatim-пути (`\\?\C:\...`), возвращаемого `std::fs::canonicalize`.
fn is_unc_network_path(raw: &str) -> bool {
    if raw.starts_with("//") {
        return true;
    }
    let upper = raw.to_ascii_uppercase();
    if upper.starts_with(r"\\?\UNC\") || upper.starts_with(r"\\.\") {
        return true;
    }
    raw.starts_with(r"\\") && !raw.starts_with(r"\\?\")
}

fn is_forbidden_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    FORBIDDEN_ENV_FRAGMENTS.iter().any(|frag| upper.contains(frag))
}

fn render_bot_yaml(profile: &BotProfile) -> String {
    let mode = serde_json::to_value(profile.mode)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "hermes_connected".to_string());
    let style = serde_json::to_value(profile.response_style)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "concise_dialogue".to_string());
    let tools_yaml = profile
        .sandbox
        .allowed_tools
        .iter()
        .map(|t| format!("    - {}", yaml_quote(t)))
        .collect::<Vec<_>>()
        .join("
");
    format!(
        "id: {}
name: {}
mode: {}
display_name: {}
response_style: {}
voice_enabled: {}
barge_in_enabled: {}
tts_voice: {}
sandbox:
  isolated_to_config_dir: {}
  allow_host_fs: {}
  allow_shell: {}
  allowed_tools:
{}
",
        yaml_quote(&profile.id),
        yaml_quote(&profile.name),
        mode,
        yaml_quote(&profile.display_name),
        style,
        profile.voice_enabled,
        profile.barge_in_enabled,
        profile
            .tts_voice
            .as_deref()
            .map(yaml_quote)
            .unwrap_or_else(|| "null".to_string()),
        profile.sandbox.isolated_to_config_dir,
        profile.sandbox.allow_host_fs,
        profile.sandbox.allow_shell,
        tools_yaml,
    )
}

fn yaml_quote(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provision_creates_bot_yaml_instructions_and_tools() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sandbox = CeSandbox::new(tmp.path()).expect("sandbox");
        let mut profile = BotProfile::built_in_default();
        profile.id = "bot_alpha_1".to_string();
        profile.instructions = "Отвечай как технический секретарь.".to_string();

        let provisioned = sandbox.provision_profile(&profile).expect("provision");
        assert!(provisioned.verification.enforced);
        assert!(provisioned.verification.strict);
        assert!(provisioned.bot_yaml.exists());
        assert!(provisioned.instructions_md.exists());
        assert!(provisioned.tools_json.exists());

        let yaml = std::fs::read_to_string(&provisioned.bot_yaml).expect("read yaml");
        assert!(yaml.contains("allow_host_fs: false"));
        assert!(yaml.contains("allow_shell: false"));

        let tools: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&provisioned.tools_json).unwrap())
                .unwrap();
        assert_eq!(tools["allow_shell"], serde_json::json!(false));
    }

    #[test]
    fn fail_closed_rejects_loosened_ce_builtin_policies() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sandbox = CeSandbox::new(tmp.path()).expect("sandbox");

        // 1. allow_host_fs = true -> отказ.
        let mut p1 = BotProfile::built_in_default();
        p1.sandbox.allow_host_fs = true;
        assert!(matches!(
            sandbox.provision_profile(&p1),
            Err(SandboxError::PolicyViolation(_))
        ));

        // 2. allow_shell = true -> отказ.
        let mut p2 = BotProfile::built_in_default();
        p2.sandbox.allow_shell = true;
        assert!(matches!(
            sandbox.provision_profile(&p2),
            Err(SandboxError::PolicyViolation(_))
        ));

        // 3. isolated_to_config_dir = false -> отказ.
        let mut p3 = BotProfile::built_in_default();
        p3.sandbox.isolated_to_config_dir = false;
        assert!(matches!(
            sandbox.provision_profile(&p3),
            Err(SandboxError::PolicyViolation(_))
        ));

        // 4. Запрещённый shell/fs инструмент -> отказ.
        let mut p4 = BotProfile::built_in_default();
        p4.sandbox.allowed_tools.push("shell.exec".to_string());
        assert!(matches!(
            sandbox.provision_profile(&p4),
            Err(SandboxError::PolicyViolation(_))
        ));
    }

    #[test]
    fn path_traversal_and_invalid_ids_are_rejected() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sandbox = CeSandbox::new(tmp.path()).expect("sandbox");

        for bad_id in ["", "../escape", "bot/../../etc", "bot\\evil", "-leading-dash", "a b"] {
            assert!(matches!(
                CeSandbox::validate_id(bad_id),
                Err(SandboxError::InvalidBotId(_))
            ));
        }

        for bad_path in [
            "../outside.txt",
            "sub/../../escape.txt",
            r"\\server\share\secret",
            "//server/share/secret",
            "bad\0name",
        ] {
            assert!(matches!(
                CeSandbox::validate_path_within(sandbox.bots_root(), bad_path),
                Err(SandboxError::PathEscape(_))
            ));
        }

        // Абсолютный путь вне корня песочницы также отвергается.
        let outside = std::env::temp_dir().join("callega_outside_probe.txt");
        assert!(matches!(
            CeSandbox::validate_path_within(sandbox.bots_root(), &outside),
            Err(SandboxError::PathEscape(_))
        ));
    }

    #[test]
    fn sanitized_env_strips_secrets_and_user_homes() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let sandbox = CeSandbox::new(tmp.path()).expect("sandbox");
        let profile = BotProfile::built_in_default();
        let prov = sandbox.provision_profile(&profile).expect("prov");
        let session_dir = sandbox.prepare_meeting_dir("gm_test_session").expect("session");

        let env = sandbox
            .build_sanitized_env(&profile, &prov.profile_dir, &session_dir)
            .expect("env");
        assert_eq!(env.get("CALLEGA_SANDBOX_ENFORCED").map(String::as_str), Some("1"));
        assert_eq!(env.get("NO_PROXY").map(String::as_str), Some("127.0.0.1,localhost"));
        assert!(!env.contains_key("HOME"));
        assert!(!env.contains_key("USERPROFILE"));
        assert!(!env.contains_key("LOCALAPPDATA"));
        assert!(!env.contains_key("OPENAI_API_KEY"));
        assert!(!env.contains_key("HERMES_SESSION_ID"));
        assert!(sandbox.bots_root().starts_with(sandbox.data_root()));
        assert!(sandbox.meetings_root().starts_with(sandbox.data_root()));
        let tmp_val = std::fs::canonicalize(env.get("TMP").expect("TMP")).expect("canon tmp");
        assert!(tmp_val.starts_with(sandbox.data_root()));
    }

    #[cfg(windows)]
    #[test]
    fn windows_junction_escape_for_bots_or_tmp_is_rejected() {
        let root_tmp = tempfile::tempdir().expect("root");
        let outside = tempfile::tempdir().expect("outside");
        let escaped_bots = root_tmp.path().join("bots");

        // Создаём реальный Windows directory junction (не требует прав администратора).
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &escaped_bots.to_string_lossy(),
                &outside.path().to_string_lossy(),
            ])
            .status();
        if let Ok(st) = status {
            if st.success() {
                assert!(matches!(
                    CeSandbox::new(root_tmp.path()),
                    Err(SandboxError::PathEscape(_))
                ));
            }
        }

        // Проверяем также junction escape для meetings/<id>/tmp.
        let root_tmp2 = tempfile::tempdir().expect("root2");
        let sandbox = CeSandbox::new(root_tmp2.path()).expect("sandbox2");
        let meeting_dir = sandbox.meetings_root().join("gm_junc");
        std::fs::create_dir_all(&meeting_dir).expect("mkdir");
        let escaped_tmp = meeting_dir.join("tmp");
        let status2 = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &escaped_tmp.to_string_lossy(),
                &outside.path().to_string_lossy(),
            ])
            .status();
        if let Ok(st) = status2 {
            if st.success() {
                assert!(matches!(
                    sandbox.prepare_meeting_dir("gm_junc"),
                    Err(SandboxError::PathEscape(_))
                ));
            }
        }
    }
}
