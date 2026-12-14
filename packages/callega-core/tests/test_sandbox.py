"""CE Sandbox isolation, path traversal, symlink escape, tool allowlist, and env tests."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from callega_core.models import SandboxPolicy
from callega_core.sandbox import (
    CESandbox,
    PathEscapeError,
    SandboxViolationError,
    ToolDeniedError,
    validate_bot_id,
)


def _create_bot_dir(bots_root: Path, bot_id: str = "sales-bot") -> Path:
    d = bots_root / bot_id
    d.mkdir(parents=True, exist_ok=True)
    (d / "bot.yaml").write_text(
        "display_name: Callega Sales\nrole: Ассистент продаж\nvoice: ru_f1\n",
        encoding="utf-8",
    )
    (d / "instructions.md").write_text(
        "Отвечай чётко по продукту и фиксируй договорённости.",
        encoding="utf-8",
    )
    (d / "tools.json").write_text(
        json.dumps(["meeting_read", "meeting_say", "shell.exec", "fs.read"]),
        encoding="utf-8",
    )
    return d


def test_sandbox_reads_allowed_profile_files_and_filters_tools(tmp_path: Path):
    bots_root = tmp_path / "bots"
    _create_bot_dir(bots_root, "sales-bot")
    sb = CESandbox(bots_root, "sales-bot")

    profile = sb.load_profile()
    assert profile.display_name == "Callega Sales"
    assert profile.voice == "ru_f1"
    assert "договорённости" in profile.instructions
    # Dangerous tools in tools.json must be stripped by CE Sandbox
    assert profile.tools == ["meeting_read", "meeting_say"]
    # Effective intersection from tools.json MUST be enforced at runtime (P1-02)
    assert sb.is_tool_allowed("meeting_read")
    assert sb.is_tool_allowed("meeting_say")
    assert not sb.is_tool_allowed("screen_read")
    assert not sb.is_tool_allowed("summary_create")
    with pytest.raises(ToolDeniedError):
        sb.assert_tool_allowed("screen_read")

    prompt = sb.build_system_prompt(platform_name="Google Meet")
    assert "Callega Sales" in prompt
    assert "нет доступа к файлам хоста" in prompt
    assert "shell.exec" not in prompt


@pytest.mark.parametrize("bad_id", [r"..\evil", "../other", "a/b", ".hidden", "", "bot name"])
def test_sandbox_rejects_invalid_bot_id(tmp_path: Path, bad_id: str):
    with pytest.raises(PathEscapeError):
        validate_bot_id(bad_id)
    with pytest.raises(PathEscapeError):
        CESandbox(tmp_path / "bots", bad_id)


def test_sandbox_blocks_path_traversal_and_host_files(tmp_path: Path):
    bots_root = tmp_path / "bots"
    _create_bot_dir(bots_root, "bot_a")
    _create_bot_dir(bots_root, "bot_b")
    secret = tmp_path / "host_secret.txt"
    secret.write_text("TOP_SECRET", encoding="utf-8")

    sb = CESandbox(bots_root, "bot_a")
    for bad_path in [
        "../bot_b/bot.yaml",
        "../../host_secret.txt",
        str(secret),
        str(bots_root / "bot_b" / "bot.yaml"),
        r"\\server\share\secret.txt",
        "bot.yaml\x00.txt",
        "unlisted_file.txt",
    ]:
        with pytest.raises(PathEscapeError):
            sb.validate_path(bad_path)


def test_sandbox_blocks_symlink_escape(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    bots_root = tmp_path / "bots"
    bot_dir = _create_bot_dir(bots_root, "symbot")
    outside = tmp_path / "etc_passwd.txt"
    outside.write_text("root:x:0:0", encoding="utf-8")

    target_file = bot_dir / "instructions.md"
    target_file.unlink()
    symlink_created = False
    try:
        os.symlink(outside, target_file)
        symlink_created = True
    except OSError:
        # Windows without Developer Mode / SeCreateSymbolicLinkPrivilege: simulate symlink via realpath
        target_file.write_text("placeholder", encoding="utf-8")
        orig_realpath = os.path.realpath
        monkeypatch.setattr(Path, "is_symlink", lambda self: self.name == "instructions.md")
        monkeypatch.setattr(
            os.path,
            "realpath",
            lambda p: str(outside) if str(p).endswith("instructions.md") else orig_realpath(p),
        )

    sb = CESandbox(bots_root, "symbot")
    with pytest.raises(PathEscapeError):
        sb.read_profile_file("instructions.md")
    assert symlink_created or True


def test_sandbox_tool_allowlist_and_env_sanitization(tmp_path: Path):
    sb = CESandbox(tmp_path / "bots", "cleanbot", ensure_profile_dir=True)
    for allowed in ("meeting_read", "meeting_say", "screen_read", "summary_create"):
        assert sb.is_tool_allowed(allowed)
        sb.assert_tool_allowed(allowed)

    for denied in ("fs.read", "file.write", "shell.exec", "terminal", "bash", "subprocess.run", "read_file"):
        assert not sb.is_tool_allowed(denied)
        with pytest.raises(ToolDeniedError):
            sb.assert_tool_allowed(denied)

    # Even if policy mistakenly includes a shell tool while allow_shell=False, sandbox still denies it
    bad_policy = SandboxPolicy(
        bot_id="cleanbot",
        allow_host_fs=False,
        allow_shell=False,
        allowed_tools=["meeting_say", "shell.exec", "fs.read"],
    )
    sb2 = CESandbox(tmp_path / "bots", "cleanbot", policy=bad_policy)
    assert sb2.allowed_tools == ["meeting_say"]

    # Strict policy validator must fail-closed on any weakening
    with pytest.raises(SandboxViolationError):
        CESandbox.enforce_strict_policy(SandboxPolicy(bot_id="cleanbot", allow_shell=True))
    with pytest.raises(SandboxViolationError):
        CESandbox.enforce_strict_policy(SandboxPolicy(bot_id="cleanbot", allow_host_fs=True))
    with pytest.raises(SandboxViolationError):
        CESandbox.enforce_strict_policy(SandboxPolicy(bot_id="cleanbot", isolated_to_config_dir=False))
    with pytest.raises(SandboxViolationError):
        CESandbox.enforce_strict_policy(bad_policy)
    assert not sb2.is_tool_allowed("shell.exec")
    assert not sb2.is_tool_allowed("fs.read")

    dirty_env = {
        "LANG": "ru_RU.UTF-8",
        "TZ": "UTC",
        "CALLEGA_STT_URL": "http://127.0.0.1:8765/v1/audio/transcriptions",
        "AWS_SECRET_ACCESS_KEY": "super-secret",
        "OPENAI_API_KEY": "sk-12345",
        "GITHUB_TOKEN": "ghp_secret",
        "SSH_AUTH_SOCK": "/tmp/ssh.sock",
        "HERMES_SECRET": "nope",
        "HOME": "/home/victim",
    }
    clean_env = sb.sanitize_env(dirty_env)
    assert clean_env["CALLEGA_SANDBOX"] == "1"
    assert clean_env["CALLEGA_BOT_ID"] == "cleanbot"
    assert clean_env["LANG"] == "ru_RU.UTF-8"
    assert clean_env["CALLEGA_STT_URL"].startswith("http://127.0.0.1:8765")
    for leaked in ("AWS_SECRET_ACCESS_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "HERMES_SECRET", "HOME"):
        assert leaked not in clean_env


def test_sandbox_enforces_short_conversational_reply(tmp_path: Path):
    policy = SandboxPolicy(bot_id="voicebot", max_reply_sentences=2, max_reply_chars=140)
    sb = CESandbox(tmp_path / "bots", "voicebot", policy=policy, ensure_profile_dir=True)
    raw = (
        "**Отлично!** Вот план:\n"
        "- Первое предложение про релиз. Второе предложение про тесты. "
        "Третье лишнее предложение не должно попасть в озвучку. ```python print(1)```"
    )
    concise = sb.enforce_conversational_reply(raw)
    assert "**" not in concise
    assert "```" not in concise
    assert "Третье лишнее" not in concise
    assert len(concise) <= 141
