"""CE Sandbox (Callega Engine) — strict isolation for meeting bots.

By default, a CE bot is strictly isolated from all host files outside its own
profile directory (``bots/<bot_id>/``: ``bot.yaml``, ``instructions.md``, ``tools.json``),
has no filesystem or shell tool access, receives a sanitized environment, and
is constrained to short conversational voice replies.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Optional

import yaml

from .models import (
    BotProfile,
    DEFAULT_ALLOWED_PROFILE_FILES,
    DEFAULT_ALLOWED_TOOLS,
    DEFAULT_SAFE_ENV_KEYS,
    SandboxPolicy,
)

DEFAULT_MEETING_TOOLS: tuple[str, ...] = DEFAULT_ALLOWED_TOOLS

_BOT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?…])\s+")
_CODE_BLOCK_RE = re.compile(r"```.*?```", re.DOTALL)
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_SECRET_ENV_RE = re.compile(
    r"(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|CREDENTIAL|COOKIE|SESSION_KEY|AWS_|GITHUB_|GITLAB_|SSH_|OPENAI_|ANTHROPIC_|GOOGLE_|HERMES_)",
    re.IGNORECASE,
)

_FS_TOOL_PREFIXES: tuple[str, ...] = (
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
)
_SHELL_TOOL_PREFIXES: tuple[str, ...] = (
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
)

DEFAULT_SHORT_STYLE_GUARD = (
    "Ограничения CE Sandbox: у тебя нет доступа к файлам хоста, терминалу или внешним секретам. "
    "Отвечай коротко, естественной устной речью для голосовой озвучки: максимум 1–2 предложения, "
    "без списков, звёздочек, ссылок, markdown-разметки и блоков кода."
)


class SandboxViolationError(PermissionError):
    """Base error raised when a CE bot attempts an operation outside its sandbox."""


class PathEscapeError(SandboxViolationError):
    """Raised on path traversal, symlink escape, or unauthorized host file access."""


class ToolDeniedError(SandboxViolationError):
    """Raised when a tool is outside the sandbox allowlist or explicitly forbidden."""


def validate_bot_id(bot_id: str) -> str:
    """Validate ``bot_id`` so it cannot escape ``bots/<bot_id>/``."""
    clean = (bot_id or "").strip()
    if not clean or not _BOT_ID_RE.match(clean):
        raise PathEscapeError(f"Invalid bot_id for CE Sandbox: {bot_id!r}")
    return clean


def _is_fs_tool(name: str) -> bool:
    low = name.strip().lower()
    return any(low == p or low.startswith(p) for p in _FS_TOOL_PREFIXES)


def _is_shell_tool(name: str) -> bool:
    low = name.strip().lower()
    return any(low == p or low.startswith(p) for p in _SHELL_TOOL_PREFIXES)


class CESandbox:
    """Enforces filesystem, tool, env, and response-style isolation for a CE bot."""

    def __init__(
        self,
        bots_root: str | Path,
        bot_id: str = "default",
        *,
        policy: Optional[SandboxPolicy] = None,
        ensure_profile_dir: bool = False,
    ) -> None:
        self.bot_id = validate_bot_id(bot_id)
        self.bots_root = Path(os.path.realpath(str(bots_root)))
        self.policy = policy.model_copy(update={"bot_id": self.bot_id}) if policy is not None else SandboxPolicy(bot_id=self.bot_id)

        raw_profile_dir = self.bots_root / self.bot_id
        if ensure_profile_dir:
            raw_profile_dir.mkdir(parents=True, exist_ok=True)

        # Detect symlink escape on the profile directory itself
        if raw_profile_dir.is_symlink():
            resolved = Path(os.path.realpath(str(raw_profile_dir)))
            if not self._is_within(resolved, self.bots_root):
                raise PathEscapeError(
                    f"Bot profile directory symlink escapes bots_root: {raw_profile_dir} -> {resolved}"
                )
        self.profile_dir = Path(os.path.realpath(str(raw_profile_dir)))
        if not self._is_within(self.profile_dir, self.bots_root):
            raise PathEscapeError(
                f"Bot profile directory escapes bots_root: {self.profile_dir}"
            )
        # Effective runtime tool allowlist (populated by tools.json intersection in load_profile).
        self._effective_allowed_tools: Optional[list[str]] = None
        self._refresh_effective_tools_if_present()

    @staticmethod
    def enforce_strict_policy(policy: SandboxPolicy) -> SandboxPolicy:
        """Fail-closed validation forbidding any weakening of the strict CE Sandbox baseline."""
        if not policy.isolated_to_config_dir:
            raise SandboxViolationError("isolated_to_config_dir must be True for CE Sandbox")
        if policy.allow_host_fs:
            raise SandboxViolationError("allow_host_fs must be False for CE Sandbox")
        if policy.allow_shell:
            raise SandboxViolationError("allow_shell must be False for CE Sandbox")
        if not policy.allowed_tools:
            raise SandboxViolationError("allowed_tools must not be empty")
        canonical = {t.lower() for t in DEFAULT_ALLOWED_TOOLS}
        for tool in policy.allowed_tools:
            low = (tool or "").strip().lower()
            if not low or low == "*" or _is_fs_tool(low) or _is_shell_tool(low) or low not in canonical:
                raise SandboxViolationError(
                    f"Tool {tool!r} is outside strict CE Sandbox allowlist {list(DEFAULT_ALLOWED_TOOLS)}"
                )
        allowed_files = set(DEFAULT_ALLOWED_PROFILE_FILES)
        for fname in policy.allowed_profile_files:
            clean_f = (fname or "").strip().lstrip("/")
            if clean_f not in allowed_files:
                raise SandboxViolationError(
                    f"Profile file {fname!r} is outside strict CE Sandbox allowlist {list(DEFAULT_ALLOWED_PROFILE_FILES)}"
                )
        for env_key in policy.allowed_env_keys:
            ku = (env_key or "").strip().upper()
            if not ku or _SECRET_ENV_RE.search(ku):
                raise SandboxViolationError(f"Forbidden env key {env_key!r} in CE Sandbox policy")
        return policy

    def _is_tool_allowed_by_base_policy(self, tool_name: str) -> bool:
        clean = (tool_name or "").strip().lower()
        if not clean:
            return False
        if not self.policy.allow_host_fs and _is_fs_tool(clean):
            return False
        if not self.policy.allow_shell and _is_shell_tool(clean):
            return False
        allowed = {t.strip().lower() for t in self.policy.allowed_tools if t and t.strip()}
        return clean in allowed

    def _refresh_effective_tools_if_present(self) -> None:
        tools_path = self.profile_dir / "tools.json"
        if tools_path.is_file():
            self._apply_tools_json(self.read_profile_file("tools.json", default=""))

    def _apply_tools_json(self, raw_tools: str, *, strict_check: bool = False) -> list[str]:
        if not raw_tools.strip():
            self._effective_allowed_tools = None
            return self.allowed_tools
        parsed_tools = json.loads(raw_tools)
        requested_tools: Optional[list[str]] = None
        if isinstance(parsed_tools, list):
            requested_tools = [str(t).strip() for t in parsed_tools if str(t).strip()]
        elif isinstance(parsed_tools, dict):
            if strict_check:
                if parsed_tools.get("allow_host_fs") is True:
                    raise SandboxViolationError("tools.json cannot enable allow_host_fs")
                if parsed_tools.get("allow_shell") is True:
                    raise SandboxViolationError("tools.json cannot enable allow_shell")
                if parsed_tools.get("isolated_to_config_dir") is False:
                    raise SandboxViolationError("tools.json cannot disable isolated_to_config_dir")
            if isinstance(parsed_tools.get("allowed_tools"), list):
                requested_tools = [str(t).strip() for t in parsed_tools["allowed_tools"] if str(t).strip()]
        if requested_tools is None:
            self._effective_allowed_tools = None
            return self.allowed_tools
        effective: list[str] = []
        seen: set[str] = set()
        for t in requested_tools:
            low = t.strip().lower()
            if self._is_tool_allowed_by_base_policy(low) and low not in seen:
                seen.add(low)
                effective.append(low)
        self._effective_allowed_tools = effective
        return list(effective)

    @staticmethod
    def _is_within(target: Path, root: Path) -> bool:
        t_norm = os.path.normcase(os.path.realpath(str(target)))
        r_norm = os.path.normcase(os.path.realpath(str(root)))
        try:
            return os.path.commonpath([r_norm, t_norm]) == r_norm
        except ValueError:
            # Different drives on Windows
            return False

    def validate_path(
        self,
        candidate: str | Path,
        *,
        require_allowed_profile_file: bool = True,
    ) -> Path:
        """Resolve *candidate* inside ``bots/<bot_id>/`` and reject any traversal or symlink escape."""
        raw = str(candidate)
        if not raw or "\x00" in raw:
            raise PathEscapeError("Empty path or NUL byte rejected by CE Sandbox")

        # Reject explicit UNC network paths and raw parent traversal segments
        if raw.startswith("\\") or raw.startswith("//"):
            raise PathEscapeError(f"UNC/network path rejected by CE Sandbox: {raw!r}")

        p = Path(raw)
        if ".." in p.parts:
            raise PathEscapeError(f"Path traversal ('..') rejected by CE Sandbox: {raw!r}")

        if p.is_absolute():
            joined = p
        else:
            joined = self.profile_dir / p

        # Walk every prefix component to catch symlink escapes before/during resolution
        cur = Path(joined.anchor) if joined.is_absolute() else self.profile_dir
        for part in joined.parts[1:] if joined.is_absolute() else joined.parts:
            cur = cur / part
            if cur.is_symlink():
                resolved_link = Path(os.path.realpath(str(cur)))
                if not self._is_within(resolved_link, self.profile_dir):
                    raise PathEscapeError(
                        f"Symlink escape rejected by CE Sandbox: {cur} -> {resolved_link}"
                    )

        real_target = Path(os.path.realpath(str(joined)))
        if not self._is_within(real_target, self.profile_dir):
            raise PathEscapeError(
                f"Host path access denied by CE Sandbox: {raw!r} resolved to {real_target}"
            )

        if require_allowed_profile_file and not self.policy.allow_host_fs:
            rel = real_target.relative_to(self.profile_dir)
            rel_posix = rel.as_posix()
            allowed_set = {f.strip().lstrip("/") for f in self.policy.allowed_profile_files}
            if rel_posix not in allowed_set:
                raise PathEscapeError(
                    f"File {rel_posix!r} is not in allowed CE profile files: {sorted(allowed_set)}"
                )

        return real_target

    def read_profile_file(self, filename: str, *, default: Optional[str] = None) -> str:
        """Safely read an allowlisted UTF-8 file from ``bots/<bot_id>/``."""
        safe_path = self.validate_path(filename, require_allowed_profile_file=True)
        if not safe_path.is_file():
            if default is not None:
                return default
            raise FileNotFoundError(f"Sandbox profile file not found: {safe_path.name}")
        if safe_path.is_symlink():
            # Double-check symlink target right before opening
            resolved = Path(os.path.realpath(str(safe_path)))
            if not self._is_within(resolved, self.profile_dir):
                raise PathEscapeError(f"Symlink escape detected on open: {safe_path}")
        size = safe_path.stat().st_size
        if size > self.policy.max_profile_file_bytes:
            raise SandboxViolationError(
                f"Profile file {safe_path.name} exceeds limit ({size} > {self.policy.max_profile_file_bytes} bytes)"
            )
        return safe_path.read_text(encoding="utf-8", errors="replace")

    def is_tool_allowed(self, tool_name: str) -> bool:
        clean = (tool_name or "").strip().lower()
        if not self._is_tool_allowed_by_base_policy(clean):
            return False
        if self._effective_allowed_tools is not None:
            return clean in self._effective_allowed_tools
        return True

    def assert_tool_allowed(self, tool_name: str) -> None:
        if not self.is_tool_allowed(tool_name):
            raise ToolDeniedError(
                f"Tool {tool_name!r} is denied by CE Sandbox policy for bot {self.bot_id!r}"
            )

    @property
    def allowed_tools(self) -> list[str]:
        """Effective allowlisted tools after applying host-fs/shell and tools.json intersection."""
        if self._effective_allowed_tools is not None:
            return list(self._effective_allowed_tools)
        out: list[str] = []
        for t in self.policy.allowed_tools:
            low = t.strip().lower()
            if self._is_tool_allowed_by_base_policy(low) and low not in out:
                out.append(low)
        return out

    def sanitize_env(self, env: Optional[Mapping[str, str]] = None) -> dict[str, str]:
        """Return a minimal sanitized environment stripped of host secrets and paths."""
        source = os.environ if env is None else env
        allowed_keys = {k.strip().upper() for k in self.policy.allowed_env_keys if k and k.strip()}
        # Also always allow default safe keys
        allowed_keys.update(k.upper() for k in DEFAULT_SAFE_ENV_KEYS)
        clean: dict[str, str] = {}
        for k, v in source.items():
            ku = str(k).upper()
            if ku not in allowed_keys:
                continue
            if _SECRET_ENV_RE.search(ku):
                continue
            clean[str(k)] = str(v)
        clean["CALLEGA_SANDBOX"] = "1"
        clean["CALLEGA_BOT_ID"] = self.bot_id
        return clean

    def load_profile(self) -> BotProfile:
        """Load ``bot.yaml``, ``instructions.md``, and ``tools.json`` strictly inside the sandbox."""
        meta: dict[str, Any] = {}
        raw_yaml = self.read_profile_file("bot.yaml", default="")
        if raw_yaml.strip():
            parsed = yaml.safe_load(raw_yaml)
            if isinstance(parsed, dict):
                meta = parsed

        instructions = self.read_profile_file("instructions.md", default="").strip()
        if not instructions and isinstance(meta.get("instructions"), str):
            instructions = meta["instructions"].strip()

        raw_tools = self.read_profile_file("tools.json", default="")
        strict_env = os.environ.get("CALLEGA_SANDBOX_ENFORCED") == "1"
        effective_tools = self._apply_tools_json(raw_tools, strict_check=strict_env)

        return BotProfile(
            bot_id=self.bot_id,
            display_name=str(meta.get("display_name") or meta.get("name") or "Callega").strip(),
            role=str(meta.get("role") or "Проактивный коллега").strip(),
            language=str(meta.get("language") or "ru").strip(),
            voice=str(meta.get("tts_voice") or meta.get("voice") or "ru_m5").strip(),
            instructions=instructions,
            tools=effective_tools,
            sandbox_policy=self.policy,
            profile_dir=str(self.profile_dir),
        )

    def build_system_prompt(
        self,
        *,
        platform_name: str = "онлайн-встреча",
        extra_instructions: str = "",
    ) -> str:
        """Build the sandboxed system prompt from ``bots/<bot_id>/`` + short conversational rules."""
        profile = self.load_profile()
        parts: list[str] = [
            f"Ты — {profile.display_name}, {profile.role} в звонке ({platform_name})."
        ]
        if profile.instructions:
            parts.append(profile.instructions)
        if extra_instructions and extra_instructions.strip():
            parts.append(extra_instructions.strip())
        if self.policy.enforce_short_dialogue_style:
            parts.append(DEFAULT_SHORT_STYLE_GUARD)
        tools_list = ", ".join(profile.tools) if profile.tools else "none"
        parts.append(f"Разрешённые инструменты CE Sandbox: {tools_list}.")
        return "\n\n".join(parts)

    def enforce_conversational_reply(self, text: str) -> str:
        """Keep bot voice replies concise, plain-text, and within CE Sandbox limits."""
        s = _CODE_BLOCK_RE.sub(" ", text or "")
        s = _MD_LINK_RE.sub(r"\1", s)
        s = s.replace("**", " ").replace("__", " ").replace("`", " ")
        s = re.sub(r"(?m)^\s*(?:[-*•]+|\d+[.)]|#+)\s*", " ", s)
        s = s.replace("*", " ")
        s = re.sub(r"\s+", " ", s).strip()
        if not s or not self.policy.enforce_short_dialogue_style:
            return s

        sentences = [p.strip() for p in _SENTENCE_SPLIT_RE.split(s) if p.strip()]
        if len(sentences) > self.policy.max_reply_sentences:
            s = " ".join(sentences[: self.policy.max_reply_sentences]).strip()

        max_chars = self.policy.max_reply_chars
        if len(s) > max_chars:
            cut = s[:max_chars].rsplit(" ", 1)[0].rstrip(",;:-— ")
            s = (cut or s[:max_chars]).rstrip(".!?…") + "."
        return s
