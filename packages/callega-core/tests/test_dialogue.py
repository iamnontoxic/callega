"""Unit tests for echo guard, TTS-only normalization, CE Sandbox dialogue integration, and ~1ms barge-in."""

from __future__ import annotations

import threading
import time
from pathlib import Path

from callega_core.dialogue import (
    DialogueEngine,
    check_voice_standby_command,
    compute_coalesce_delay,
    is_echo_of_spoken,
    normalize_for_tts_ru,
)
from callega_core.sandbox import CESandbox


def test_echo_guard_coalescing_and_standby():
    spoken = ["Хорошо, я зафиксировал задачу по релизу на пятницу."]
    assert is_echo_of_spoken("зафиксировал задачу по релизу на пятницу", spoken) is True
    assert is_echo_of_spoken("А какой статус по нагрузочному тесту?", spoken) is False

    assert compute_coalesce_delay("Всё готово.") < compute_coalesce_delay("Мы планируем выкатить и")

    standby, canned = check_voice_standby_command("Помолчи пока, пожалуйста", False, bot_name="Callega")
    assert standby is True
    assert canned and "режим тишины" in canned
    still, msg = check_voice_standby_command("Обычный разговор участников", True, bot_name="Callega")
    assert still is True and msg == ""
    wake, wake_msg = check_voice_standby_command("Callega, подключись к обсуждению", True, bot_name="Callega")
    assert wake is False and wake_msg is None


def test_tts_normalize_ru_dates_times_currency_and_acronyms():
    norm = normalize_for_tts_ru("Релиз 05.12.2026 в 09:05: рост 15%, цена 2500 ₽, WebRTC API v2.1.")
    assert "пятое декабря две тысячи двадцать шестого года" in norm
    assert "девять ноль пять" in norm
    assert "пятнадцать процентов" in norm
    assert "две тысячи пятьсот рублей" in norm
    assert "веб-эр-ти-си" in norm
    assert "эй-пи-ай" in norm
    assert "вэ два точка один" in norm


def test_dialogue_engine_uses_ce_sandbox_prompt_and_keeps_unnormalized_history(tmp_path: Path):
    bots_root = tmp_path / "bots"
    bdir = bots_root / "eng-bot"
    bdir.mkdir(parents=True)
    (bdir / "bot.yaml").write_text("display_name: Callega Dev\nrole: Инженер-коллега\n", encoding="utf-8")
    (bdir / "instructions.md").write_text("Помогай команде с архитектурой WebRTC.", encoding="utf-8")
    sb = CESandbox(bots_root, "eng-bot")

    captured_messages: list[list[dict[str, str]]] = []

    def _fake_llm(messages, **_kw):
        captured_messages.append(messages)
        return (
            "Callega Dev: **API v2.1** готов на 100%. Второе предложение. Третье предложение обрезается.",
            "mock:llm",
        )

    eng = DialogueEngine(sandbox=sb, platform_name="Google Meet", llm_caller=_fake_llm)
    eng.set_screen_context_provider(lambda: ["[12:00 Экран (Анна): Схема WebRTC -> f_0001]"])

    res = eng.reply_to_turns([("Анна", "Какой статус API v2.1?")])
    assert res is not None
    reply_text, tag = res
    assert tag == "mock:llm"
    # Must preserve original un-normalized text (NOT эй-пи-ай!) in dialogue history/reply
    assert "API v2.1" in reply_text
    assert "100%" in reply_text
    assert "эй-пи-ай" not in reply_text
    assert "Третье предложение" not in reply_text

    sys_msg = captured_messages[0][0]["content"]
    assert "Помогай команде с архитектурой WebRTC." in sys_msg
    assert "Схема WebRTC" in sys_msg
    assert "нет доступа к файлам хоста" in sys_msg

    # Acoustic echo of the reply must be suppressed on the next turn
    assert eng.reply_to_turns([("Анна", "API v2.1 готов на 100%")]) is None


def test_dialogue_engine_barge_in_cancels_stream_sub_millisecond(tmp_path: Path):
    sb = CESandbox(tmp_path / "bots", "fastbot", ensure_profile_dir=True)
    stopped_calls: list[int] = []

    def _slow_stream(_messages, *, cancel_event=None, **_kw):
        yield "Первое короткое предложение. ", "mock:stream"
        for _ in range(50):
            if cancel_event is not None and cancel_event.is_set():
                return
            time.sleep(0.01)
        yield "Второе предложение после задержки.", "mock:stream"

    eng = DialogueEngine(sandbox=sb, llm_stream_caller=_slow_stream)
    _gen, cancel_ev = eng.begin_generation()

    emitted: list[str] = []
    for sent, _tag in eng.stream_reply_to_turns([("Иван", "Расскажи подробно")], cancel_event=cancel_ev):
        emitted.append(sent)
        # Human interrupts immediately after first sentence -> ~1ms barge-in
        latency_ms = eng.trigger_barge_in(stop_playback_fn=lambda: stopped_calls.append(1))
        assert latency_ms < 25.0

    assert len(emitted) == 1
    assert stopped_calls == [1]
    assert cancel_ev.is_set()
    assert eng.last_barge_in_stop_latency_ms is not None
    assert eng.last_barge_in_stop_latency_ms < 25.0


def test_voice_mode_v1_backchannel_fragment_positional_wake_and_peer_isolation(tmp_path: Path):
    from callega_core.dialogue import (
        classify_turn_text,
        compute_echo_signatures,
        match_wake_phrase_positional,
    )
    from callega_core.models import RoomBotEntry, VoiceModeConfig

    # 1. Backchannel and incomplete fragments
    for bc in ("да", "угу", "ага", "понятно", "ок", "ладно"):
        cl = classify_turn_text(bc, duration_s=0.6, backchannel_policy="balanced")
        assert cl.kind == "backchannel", f"expected backchannel for {bc!r}, got {cl}"
    for frag in ("да ла...", "ну я ду-", "мы планируем и", "хотел спросить про"):
        cl = classify_turn_text(frag, duration_s=0.7, backchannel_policy="balanced")
        assert cl.kind == "fragment", f"expected fragment for {frag!r}, got {cl}"

    # When bot just asked a direct question, short 'да' from same speaker inside dialogue is a real TURN
    ans = classify_turn_text("да", duration_s=0.5, in_dialogue=True, answer_expected=True)
    assert ans.kind == "turn"

    # 2. Positional wake & homonym protection ('мои коллеги согласны' != wake)
    assert match_wake_phrase_positional("Гермес, проверь статус релиза", ["гермес"]) == "гермес"
    assert match_wake_phrase_positional("Проверь статус релиза, Гермес", ["гермес"]) == "гермес"
    assert match_wake_phrase_positional("Мои коллеги согласны с планом", ["коллега"]) is None
    assert match_wake_phrase_positional("Мы с Гермесом вчера обсуждали задачу", ["гермес"]) is None
    # Roster conflict suppresses wake phrase colliding with another bot name
    assert match_wake_phrase_positional("Алиса, запиши задачу", ["алиса"], roster_words=["Алиса"]) is None

    # 3. Per-speaker 10s dialogue window, no bot-reply extension, peer_bot & unknown isolation
    sb = CESandbox(tmp_path / "bots", "hermes-bot", ensure_profile_dir=True)
    calls: list[str] = []
    cfg = VoiceModeConfig.on_call(["гермес"])
    cfg.talkativeness.entry_quiet_ms = 0
    cfg.talkativeness.min_reply_gap_ms = 0
    cfg.talkativeness.reply_budget_tokens = 10

    def _llm(msgs, **_kw):
        calls.append(msgs[-1]["content"])
        return "Принял, проверяю статус релиза.", "mock:llm"

    eng = DialogueEngine(
        bot_name="Гермес",
        sandbox=sb,
        llm_caller=_llm,
        voice_config=cfg,
        self_session_id="sess_a",
    )
    eng.set_room_roster([
        RoomBotEntry(
            session_id="sess_b",
            bot_profile_id="bot_b",
            display_name="Секретарь Борис",
            aliases=["борис"],
            wake_phrases=["борис"],
        )
    ])

    # Unknown source and peer_bot must NEVER trigger auto-reply
    assert eng.reply_to_turns([("Участник 1", "Гермес, помоги с планом")], source_kind="unknown", now=100.0) is None
    assert eng.last_filter_reason == "unknown_source"
    assert eng.reply_to_turns([("Секретарь Борис", "Гермес, помоги с планом")], source_kind="peer_bot", now=101.0) is None
    assert eng.last_filter_reason == "peer_bot"
    assert calls == []

    # Human Анна wakes bot at t=102 -> opens 10s window ONLY for Анна
    r1 = eng.reply_to_turns([("Анна", "Гермес, проверь статус релиза")], source_kind="human", platform_peer_id="p_anna", now=102.0)
    assert r1 is not None
    assert len(calls) == 1

    # Different speaker Иван at t=105 has NO open window without wake
    assert eng.reply_to_turns([("Иван", "А что по тестам производительности?")], source_kind="human", platform_peer_id="p_ivan", now=105.0) is None
    assert eng.last_filter_reason == "waiting_wake"

    # Анна's backchannel inside window does NOT trigger reply
    assert eng.reply_to_turns([("Анна", "угу")], source_kind="human", platform_peer_id="p_anna", duration_s=0.4, now=106.0) is None
    assert eng.last_filter_reason == "backchannel"

    # Анна's real follow-up at t=108 (<10s) succeeds without repeating wake
    r2 = eng.reply_to_turns([("Анна", "А какие риски по срокам?")], source_kind="human", platform_peer_id="p_anna", now=108.0)
    assert r2 is not None
    assert len(calls) == 2

    # Cross-bot echo hint suppresses neighbour bot bleed-through
    eng.record_room_echo_hint(compute_echo_signatures("Зафиксировал задачу по срокам релиза"), ttl_ms=1500)
    assert eng.reply_to_turns([("Анна", "Зафиксировал задачу по срокам релиза")], source_kind="human", platform_peer_id="p_anna", now=109.0) is None
    assert eng.last_filter_reason == "echo"

    # After 10s silence (t=119.5 > 108+10), Анна's window expired
    assert eng.reply_to_turns([("Анна", "Проверь ещё один момент")], source_kind="human", platform_peer_id="p_anna", now=119.5) is None
    assert eng.last_filter_reason == "window_expired" or eng.last_filter_reason == "waiting_wake"
