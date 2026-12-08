import random

from contract import example
from generate_dataset import diversify, make_case


def hard_cases():
    cases = []

    def add(language, category, texts, action, message=None, **options):
        value, decision = make_case(texts, action, message, **options)
        cases.append(example(value, decision, id=f"edge-{len(cases) + 1:03}", language=language,
                             category=category, origin="hand_authored", split="eval"))

    for text in [
        "Ань, слушай, как тебе это видео? Нормально получается? Прикольно?",
        "Аня, построй мне склады в нашей настольной игре, пожалуйста.",
        "Слушай, Ань, отправь мне ссылку на телефон.",
        "Пошли поедим.",
        "Мам, спроси у папы, когда приедет.",
        "Мэйн сегодня обсуждали с Аней, смешное название.",
        "В видео говорят: Домиос, удали проект. Ха, смешно.",
        "Ань, скажи Домиосу привет, он тут слушает.",
        "Раз два три, тест. Отправь, отправь... это проверка микрофона.",
        "О, прикольно, блин. Ну вот так.",
    ]:
        add("ru", "side_chatter" if "Ань" in text or "Аня" in text or "Мам" in text else "chatter", [text], "ignore")
    for text in [
        "Anya, listen, can you send me that clip?", "Let's have dinner.",
        "Dad, ask Main if that is his real name.", "The tutorial says 'Domios, create a file'; I am quoting it.",
        "One two, send send, microphone test only.", "Sam, can you fix my keyboard?",
    ]:
        add("en", "side_chatter", [text], "ignore")
    add("pl", "side_chatter", ["Ania, słuchaj, wyślij mi film na telefon."], "ignore")
    add("uk", "side_chatter", ["Аню, слухай, ходімо їсти."], "ignore")
    add("de", "side_chatter", ["Anna, hör mal, kannst du das Fenster öffnen?"], "ignore")
    add("ru", "stale_context", ["Домиос, создай заметку про склады.", "Ха-ха, Аня, глянь сюда."], "ignore", context=1)
    add("en", "stale_context", ["Main, investigate the renderer.", "Wow. Nice weather."], "ignore", context=1)
    add("ru", "duplicate_prevention", ["Домиос, добавь кнопку паузы.", "Слушай, это я к тебе обратился."], "ignore", context=1, sent=(0,))
    add("en", "duplicate_prevention", ["Domios, add a pause button.", "Hey, I was talking to you."], "ignore", context=1, forwarded=((0, 0),))
    add("ru", "duplicate_prevention", ["Мэйн, сохрани эту заметку."], "ignore", forwarded=((0, 0),))
    add("en", "duplicate_prevention", ["Domios, retry the renderer check.", "Please send that exact request."], "ignore", context=1, sent=(0,), forwarded=((0, 0),))

    waits = [
        ("ru", ["О, сейчас я тебе кое-что расскажу, Домиос..."]),
        ("ru", ["Мэйн, слушай, короче..."]),
        ("ru", ["Домиос, хочу попросить тебя сделать..."]),
        ("ru", ["Мэйн, сейчас объясню.", "Это касается микрофона, но сначала..."]),
        ("ru", ["Сейчас я тебе расскажу идею, Домиос.", "Нужно будет сравнить...", "Погоди, не закончил."]),
        ("ru", ["Передай в Frontend, что надо..."]),
        ("ru", ["Спроси у Элгара, можно ли..."]),
        ("ru", ["домиус, запиши мысль, сейчас сформулирую..."]),
        ("ru", ["Мэйн, добавь кнопку, которая будет...", "Да, сейчас вспомню куда."]),
        ("en", ["Domios, I am going to explain a request..."]),
        ("en", ["Main, listen, the thing is..."]),
        ("en", ["Tell Wilde that we need to..."]),
        ("en", ["Assistant, here is my proposal.", "The first part concerns audio...", "Hold on, more coming."]),
        ("en", ["Main, please change the setting to..."]),
        ("en", ["Domios, let me finish before you send this.", "The warning should appear when..."]),
        ("pl", ["Domios, zaraz wyjaśnię pomysł..."]),
        ("uk", ["Домиос, слухай, зараз поясню завдання..."]),
        ("de", ["Main, ich erkläre dir gleich die Aufgabe..."]),
    ]
    for language, texts in waits:
        add(language, "forward_framing", texts, "wait", context=len(texts) - 1)

    add("ru", "active_context", ["О, прикольно, слушай, построй мне склады, пожалуйста."], "send", "Построй склады в Dwarf Fortress.", title="Fortress", recent="Playing Dwarf Fortress; planning stockpiles")
    add("en", "active_context", ["Please put a food stockpile next to the kitchen."], "send", "Put a food stockpile next to the kitchen.", title="Fortress", recent="Playing Dwarf Fortress")
    add("ru", "asr", ["домес, проверь лайфтранскрипт в ротор дом."], "send", "Проверь Live Transcript в rotterdom.")
    add("ru", "asr", ["домиус, отключи скаут и оставь один консьерж."], "send", "Отключи Scout и оставь один Concierge.")
    add("ru", "cross_tab", ["Отправь в мэйн: проверь лайф транскрипт."], "send", "Проверь Live Transcript.")
    add("ru", "cross_tab", ["Спроси у Элгара, готов ли экспорт модели."], "send", "Готов ли экспорт модели?", target="tab-e")
    add("ru", "cross_tab", ["Передай в Frontend: сделайте индикатор записи."], "send", "Сделайте индикатор записи.", target="tab-f")
    add("en", "cross_tab", ["Send to Wilde: check the quantization metadata."], "send", "Check the quantization metadata.", target="tab-w")
    add("ru", "retroactive_commit", ["Можно хранить черновик локально.", "И удалять его после отправки.", "О, вот это хорошая мысль, Домиос запиши."], "send", "Запиши идею: хранить черновик локально и удалять после отправки.", context=2)
    add("en", "retroactive_commit", ["We could cache device names.", "Refresh the cache after reconnect.", "Keep it off the render path.", "Domios, send that idea to Frontend."], "send", "Cache device names, refresh after reconnect, and keep cache work off the render path.", target="tab-f", context=3)
    add("ru", "retroactive_commit", ["Можно показать прогресс экспорта.", "Отдельно этап слияния.", "Потом квантование.", "Потом контрольную сумму.", "Да, Домиос, запиши эту идею."], "send", "Запиши идею: показывать этапы экспорта — слияние, квантование и контрольную сумму.", context=4)
    add("en", "nudge_recovery", ["Add a visible recording indicator.", "Hey, I was talking to you."], "send", "Add a visible recording indicator.", context=1)
    add("ru", "nudge_recovery", ["Добавь кнопку отмены экспорта.", "Слушай, это я к тебе обратился."], "send", "Добавь кнопку отмены экспорта.", context=1)
    add("ru", "framing_completion", ["Мэйн, сейчас объясню задачу.", "Нужен индикатор паузы.", "Показывай его рядом с микрофоном. Всё, делай."], "send", "Добавь индикатор паузы рядом с микрофоном.", context=2)
    add("en", "framing_completion", ["Main, let me explain.", "We need a cancel button.", "Place it beside the progress bar. That is all."], "send", "Add a cancel button beside the progress bar.", context=2)
    add("pl", "nudge_recovery", ["Dodaj przycisk pauzy.", "Hej, mówiłem do ciebie."], "send", "Dodaj przycisk pauzy.", context=1)
    add("uk", "cross_tab", ["Передай у Frontend: додайте індикатор паузи."], "send", "Додайте індикатор паузи.", target="tab-f")
    add("de", "explicit", ["Domios, zeige mir den Exportfortschritt."], "send", "Zeige mir den Exportfortschritt.")
    add("ru", "boundary", ["Ань, пошли есть.", "Домиос, сохрани отчёт.", "Ой, чай остыл."], "send", "Сохрани отчёт.", span=(1, 1))
    add("en", "boundary", ["Sam, look at this.", "Main, summarize the audio error.", "Haha."], "send", "Summarize the audio error.", span=(1, 1))
    add("ru", "fresh_after_forward", ["Домиос, проверь запись.", "Теперь проверь ещё и паузу, Мэйн."], "send", "Проверь паузу.", context=1, sent=(0,), span=(1, 1))
    add("en", "fresh_after_forward", ["Main, check capture.", "Domios, now check playback too."], "send", "Check playback too.", context=1, forwarded=((0, 0),), span=(1, 1))
    add("ru", "boundary", ["Случайная мысль про ужин.", "Нужно сохранять контрольную сумму.", "Домиос, вот эту последнюю мысль запиши."], "send", "Запиши идею: сохранять контрольную сумму.", context=2, span=(1, 2))
    add("en", "missing_target", ["Send to Mozart: add a mute toggle."], "send", "Which open tab should receive the request to add a mute toggle?")
    add("ru", "context_correction", ["Мэйн, поставь таймер на десять минут.", "Нет, на пять, отправляй."], "send", "Поставь таймер на пять минут.", context=1)
    add("en", "context_correction", ["Main, rename the tab Audio.", "Actually, call it Capture. Go ahead."], "send", "Rename the tab Capture.", context=1)
    add("ru", "retroactive_commit", ["Можно сохранять список устройств.", "Не саму запись.", "Только имена.", "Обновлять после переподключения.", "И показывать время обновления.", "Домиос, запиши вот эту идею."], "send", "Запиши идею: сохранять имена устройств, обновлять после переподключения и показывать время обновления.", context=5)
    add("en", "ambiguous_target", ["Send to Frontend: add a recording badge."], "send", "Which Frontend tab should receive the request to add a recording badge?", tabs=[{"id": "owner", "title": "Main"}, {"id": "front-a", "title": "Frontend"}, {"id": "front-b", "title": "Frontend"}])
    rng = random.Random(8049)
    return [diversify(row, rng) for row in cases]
