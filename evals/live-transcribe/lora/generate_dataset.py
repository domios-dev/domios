import argparse
import hashlib
import json
import random
from collections import Counter
from pathlib import Path

from contract import dumps, example, fingerprint, unpack, write_jsonl

ROOT = Path(__file__).parent
LEXICON = {
    "ru": {
        "objects": ["Live Transcript", "rotterdom", "панель вкладок", "Dwarf Fortress", "GGUF каталог",
                    "очередь сообщений", "история речи", "настройки микрофона", "JSON schema", "Frontend",
                    "поиск памяти", "окно Colab", "GPU монитор", "список моделей", "таймер записи",
                    "поле ввода", "лог маршрутизации", "экран загрузки", "экспорт LoRA", "локальный сервер"],
        "verbs": ["Проверь", "Открой", "Опиши", "Протестируй", "Покажи", "Исследуй", "Документируй", "Найди"],
        "frame": ["Мэйн, слушай, сейчас объясню задачу...", "Домиос, погоди, расскажу идею...", "Сейчас я тебе кое-что расскажу, Main..."],
        "continuation": "И ещё один момент, пока не закончил...",
        "commit": ["О, вот это хорошая мысль, домес, запиши.", "Домиос, отправь вот эту мысль в Main."],
        "nudge": ["Слушай, это я к тебе обратился.", "Мэйн, это была просьба тебе."],
        "side": ["Ань, слушай, как тебе это видео?", "Пошли поедим, Аня.", "Маша, покажи мне телефон.", "Слушай, Саша, чай будешь?", "Ань, нормально получается? Прикольно?", "Пап, открой окно, пожалуйста."],
        "reaction": ["О, прикольно. Ну ладно.", "Раз, два, проверка микрофона.", "Блин, короче, забыл мысль.", "Просто думаю вслух, ничего не делай."],
        "route": "Передай в {title}: {task}",
        "thought": "Было бы полезно вот что: {task}",
        "suffix": " Потом сравни результат с прошлой версией.",
    },
    "en": {
        "objects": ["Live Transcript", "rotterdom", "tab panel", "Dwarf Fortress", "GGUF catalog",
                    "message queue", "speech history", "microphone settings", "JSON schema", "Frontend",
                    "memory search", "Colab window", "GPU monitor", "model list", "recording timer",
                    "composer", "routing log", "loading screen", "LoRA export", "local server"],
        "verbs": ["Check", "Open", "Describe", "Test", "Show", "Investigate", "Document", "Locate"],
        "frame": ["Main, listen, let me explain the task...", "Domios, hold on, here is my idea...", "Assistant, I am about to explain something..."],
        "continuation": "And one more thing, I have not finished...",
        "commit": ["Oh, that is a good idea, Domios, write it down.", "Domios, send that thought to Main."],
        "nudge": ["Hey, I was talking to you.", "Main, that request was for you."],
        "side": ["Anya, listen, how is that video?", "Let's eat, Anya.", "Sam, show me your phone.", "Listen, Alex, want some tea?", "Anya, does it look okay?", "Dad, open the window please."],
        "reaction": ["Oh cool. All right then.", "One two, microphone check.", "Damn, I lost my thought.", "Just thinking aloud, do not act."],
        "route": "Send to {title}: {task}",
        "thought": "Here is something that might help: {task}",
        "suffix": " Then compare the result with the previous version.",
    },
    "pl": {
        "objects": ["Live Transcript", "rotterdom", "panel kart", "Dwarf Fortress", "katalog GGUF", "kolejkę wiadomości", "historię mowy", "ustawienia mikrofonu", "JSON schema", "Frontend", "wyszukiwanie pamięci", "okno Colab", "monitor GPU", "listę modeli", "zegar nagrywania", "pole tekstowe", "dziennik routingu", "ekran ładowania", "eksport LoRA", "serwer lokalny"],
        "verbs": ["Sprawdź", "Otwórz", "Opisz", "Przetestuj", "Pokaż", "Zbadaj", "Udokumentuj", "Znajdź"],
        "frame": ["Main, słuchaj, zaraz wyjaśnię zadanie...", "Domios, poczekaj, opowiem pomysł...", "Asystencie, chcę ci coś opowiedzieć..."],
        "continuation": "Jeszcze jedna rzecz, nie skończyłem...",
        "commit": ["Dobry pomysł, Domios, zapisz to.", "Domios, wyślij tę myśl do Main."],
        "nudge": ["Hej, mówiłem do ciebie.", "Main, to była prośba do ciebie."],
        "side": ["Ania, słuchaj, podoba ci się film?", "Chodźmy jeść, Ania.", "Mamo, otwórz okno.", "Tato, chcesz herbaty?", "Ola, pokaż telefon.", "Ania, dobrze wygląda?"],
        "reaction": ["O, fajnie.", "Raz dwa, próba mikrofonu.", "Kurczę, zapomniałem.", "Tylko myślę na głos."],
        "route": "Przekaż do {title}: {task}", "thought": "Może warto: {task}",
        "suffix": " Potem porównaj wynik z poprzednią wersją.",
    },
}
LEXICON["uk"] = {
    "objects": ["Live Transcript", "rotterdom", "панель вкладок", "Dwarf Fortress", "каталог GGUF", "чергу повідомлень", "історію мовлення", "налаштування мікрофона", "JSON schema", "Frontend", "пошук пам'яті", "вікно Colab", "монітор GPU", "список моделей", "таймер запису", "поле введення", "журнал маршрутизації", "екран завантаження", "експорт LoRA", "локальний сервер"],
    "verbs": ["Перевір", "Відкрий", "Опиши", "Протестуй", "Покажи", "Досліди", "Задокументуй", "Знайди"],
    "frame": ["Main, слухай, зараз поясню завдання...", "Домиос, зачекай, розповім ідею...", "Асистенте, хочу тобі дещо розповісти..."],
    "continuation": "І ще одне, я поки не закінчив...",
    "commit": ["Гарна думка, Домиос, запиши це.", "Домиос, надішли цю думку в Main."],
    "nudge": ["Слухай, це я до тебе звернувся.", "Main, це було прохання до тебе."],
    "side": ["Аню, слухай, як тобі відео?", "Ходімо їсти, Аню.", "Мамо, відкрий вікно.", "Тату, хочеш чаю?", "Олю, покажи телефон.", "Аню, нормально виходить?"],
    "reaction": ["О, прикольно.", "Раз два, перевірка мікрофона.", "От халепа, забув.", "Просто думаю вголос."],
    "route": "Передай у {title}: {task}", "thought": "Було б корисно: {task}",
    "suffix": " Потім порівняй результат із попередньою версією.",
}
LEXICON["de"] = {
    "objects": ["Live Transcript", "rotterdom", "die Tab-Leiste", "Dwarf Fortress", "den GGUF-Katalog", "die Nachrichtenwarteschlange", "den Sprachverlauf", "die Mikrofoneinstellungen", "das JSON schema", "Frontend", "die Speichersuche", "das Colab-Fenster", "den GPU-Monitor", "die Modellliste", "den Aufnahmetimer", "das Eingabefeld", "das Routingprotokoll", "den Ladebildschirm", "den LoRA-Export", "den lokalen Server"],
    "verbs": ["Prüfe", "Öffne", "Beschreibe", "Teste", "Zeige", "Untersuche", "Dokumentiere", "Finde"],
    "frame": ["Main, hör zu, ich erkläre die Aufgabe gleich...", "Domios, warte, ich erzähle die Idee...", "Assistent, ich möchte dir etwas erklären..."],
    "continuation": "Noch eine Sache, ich bin noch nicht fertig...",
    "commit": ["Gute Idee, Domios, schreib das auf.", "Domios, sende diesen Gedanken an Main."],
    "nudge": ["Hey, ich habe mit dir gesprochen.", "Main, die Bitte war an dich gerichtet."],
    "side": ["Anna, hör mal, gefällt dir das Video?", "Lass uns essen gehen, Anna.", "Mama, öffne das Fenster.", "Papa, möchtest du Tee?", "Alex, zeig dein Handy.", "Anna, sieht das gut aus?"],
    "reaction": ["Oh, schön.", "Eins zwei, Mikrofontest.", "Mist, vergessen.", "Ich denke nur laut nach."],
    "route": "Sende an {title}: {task}", "thought": "Vielleicht wäre das hilfreich: {task}",
    "suffix": " Vergleiche danach das Ergebnis mit der vorherigen Version.",
}


def make_case(texts, action, message=None, *, context=0, target="owner", span=None,
              title="Main", recent="Working on Domios Live Transcript", sent=(), forwarded=(), seq=10, tabs=None):
    tabs = tabs if tabs is not None else [
        {"id": "owner", "title": title}, {"id": "tab-e", "title": "Elgar"},
        {"id": "tab-f", "title": "Frontend"}, {"id": "tab-w", "title": "Wilde"}]
    rows = [{"seq": seq + i, "dtMs": (i - context) * 1700, "text": text} for i, text in enumerate(texts)]
    for index in sent:
        rows[index]["sentTo"] = "tab-e"
    value = {"ownerTab": {"id": "owner", "title": title, "recentContext": recent},
             "openTabs": tabs, "contextRows": rows[:context], "unreadRows": rows[context:],
             "forwardedRanges": [{"fromSeq": seq + a, "toSeq": seq + b,
                                  "targetTabId": "tab-e", "targetTitle": "Elgar"} for a, b in forwarded]}
    start, end = span if span is not None else (0, len(rows) - 1)
    decision = {"rationale": {"ignore": "No new assistant-directed actionable request.",
                              "wait": "An assistant-directed request is still unfinished.",
                              "send": "A complete unforwarded request is directed to an open tab."}[action],
                "action": action, "sourceRange": {"fromSeq": seq + start, "toSeq": seq + end} if action == "send" else None,
                "targetTabId": target if action == "send" else None,
                "message": message if action == "send" else None}
    return value, decision


def diversify(row, rng):
    value, decision = unpack(row)
    ids = [t["id"] for t in value["openTabs"]]
    mapping = dict(zip(ids, [f"{i:08x}" for i in rng.sample(range(2**32), len(ids))]))
    value["ownerTab"]["id"] = mapping[value["ownerTab"]["id"]]
    for tab in value["openTabs"]:
        tab["id"] = mapping[tab["id"]]
    rng.shuffle(value["openTabs"])
    offset = rng.randrange(1, 5000)
    for speech in value["contextRows"] + value["unreadRows"]:
        speech["seq"] += offset
        if speech.get("sentTo"):
            speech["sentTo"] = mapping[speech["sentTo"]]
    for span in value["forwardedRanges"]:
        span["fromSeq"] += offset
        span["toSeq"] += offset
        span["targetTabId"] = mapping[span["targetTabId"]]
    if decision["sourceRange"]:
        decision["sourceRange"]["fromSeq"] += offset
        decision["sourceRange"]["toSeq"] += offset
        decision["targetTabId"] = mapping[decision["targetTabId"]]
    metadata = {k: v for k, v in row.items() if k != "messages"}
    return example(value, decision, **metadata)


def semantic_key(row):
    value, _ = unpack(row)
    names = {tab["id"]: tab["title"] for tab in value["openTabs"]}
    value["ownerTab"]["id"] = names[value["ownerTab"]["id"]]
    value["openTabs"] = sorted(names.values())
    base = min(r["seq"] for r in value["contextRows"] + value["unreadRows"])
    for speech in value["contextRows"] + value["unreadRows"]:
        speech["seq"] -= base
        speech.pop("dtMs")
        if speech.get("sentTo"):
            speech["sentTo"] = names.get(speech["sentTo"], speech["sentTo"])
    for span in value["forwardedRanges"]:
        span["fromSeq"] -= base
        span["toSeq"] -= base
        span["targetTabId"] = names.get(span["targetTabId"], span["targetTabId"])
    return dumps(value)


def generate_split(split, count, seed):
    rng = random.Random(seed)
    output, seen = [], set()
    per_action = count // 3
    languages = ["ru"] * round(per_action * .55) + ["en"] * round(per_action * .35)
    languages += [["pl", "uk", "de"][i % 3] for i in range(per_action - len(languages))]
    object_slice = slice(0, 16) if split == "train" else slice(16, 20)
    for action in ("ignore", "wait", "send"):
        for index, language in enumerate(languages):
            lex = LEXICON[language]
            for attempt in range(10000):
                obj = rng.choice(lex["objects"][object_slice])
                task = f'{rng.choice(lex["verbs"])} {obj}.'
                family = rng.randrange(6)
                if action == "ignore":
                    if family < 3:
                        texts = [task, rng.choice(lex["side"])]
                        value, decision = make_case(texts, action, context=1)
                        category = "side_chatter"
                    elif family == 3:
                        texts = [lex["thought"].format(task=task), rng.choice(lex["reaction"])]
                        value, decision = make_case(texts, action)
                        category = "thinking_aloud"
                    else:
                        texts = [f"Domios, {task}", rng.choice(lex["nudge"])]
                        value, decision = make_case(texts, action, context=1,
                                                   sent=(0,) if family == 4 else (),
                                                   forwarded=((0, 0),) if family == 5 else ())
                        category = "duplicate_prevention"
                elif action == "wait":
                    unfinished = {
                        "ru": "Тема — «{task}», а сама просьба будет такая...",
                        "en": "The topic is '{task}', and the actual request will be...",
                        "pl": "Temat to „{task}”, a właściwa prośba będzie taka...",
                        "uk": "Тема — «{task}», а саме прохання буде таке...",
                        "de": "Das Thema ist ‚{task}‘, und die eigentliche Bitte lautet...",
                    }
                    texts = [rng.choice(lex["frame"]), unfinished[language].format(task=task), lex["continuation"]]
                    texts = texts[:1 + family % 3]
                    value, decision = make_case(texts, action, context=len(texts) - 1,
                                               recent=f"Current topic: {obj}")
                    category = "forward_framing"
                else:
                    if family == 0:
                        texts = [lex["thought"].format(task=task), lex["suffix"].strip(), rng.choice(lex["commit"])]
                        value, decision = make_case(texts, action, task + lex["suffix"], context=2)
                        category = "retroactive_commit"
                    elif family == 1:
                        texts = [rng.choice(lex["frame"]), task, lex["suffix"].strip()]
                        value, decision = make_case(texts, action, task + lex["suffix"], context=2)
                        category = "framing_completion"
                    elif family == 2:
                        value, decision = make_case([task, rng.choice(lex["nudge"])], action, task, context=1)
                        category = "nudge_recovery"
                    elif family == 3:
                        tab = rng.choice([("tab-e", "Elgar"), ("tab-f", "Frontend"), ("tab-w", "Wilde")])
                        value, decision = make_case([lex["route"].format(title=tab[1], task=task)], action, task, target=tab[0])
                        category = "cross_tab"
                    elif family == 4:
                        value, decision = make_case([task], action, task, recent=f"Owner is actively inspecting {obj}")
                        category = "active_context"
                    else:
                        spoken = task.replace("Live Transcript", "лайф транскрипт").replace("rotterdom", "ротор дом") if language == "ru" else task
                        address = rng.choice(["домес", "домиус", "Мэйн"]) if language == "ru" else "Domios"
                        value, decision = make_case([f"{address}, {spoken}"], action, task)
                        category = "explicit_asr"
                item = example(value, decision, id=f"{split}-{action}-{index:04}", language=language,
                               category=category, origin="synthetic", split=split)
                key = fingerprint(item)
                if key not in seen:
                    seen.add(key)
                    output.append(item)
                    break
            else:
                raise RuntimeError("Template pool exhausted; extend semantic variety")
    rng.shuffle(output)
    return [diversify(row, rng) for row in output]


def main():
    from hard_cases import hard_cases
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=ROOT / "data")
    parser.add_argument("--seed", type=int, default=3407)
    args = parser.parse_args()
    splits = {"train": generate_split("train", 1440, args.seed),
              "validation": generate_split("validation", 240, args.seed + 1),
              "eval_cases": hard_cases()}
    seen, stats = set(), {}
    for name, rows in splits.items():
        for row in rows:
            key = semantic_key(row)
            if key in seen:
                raise ValueError(f"Duplicate input or split leakage: {row['id']}")
            seen.add(key)
        path = args.output / f"{name}.jsonl" if name != "eval_cases" else ROOT / "eval_cases.jsonl"
        write_jsonl(path, rows)
        stats[name] = {"count": len(rows), "actions": dict(Counter(unpack(r)[1]["action"] for r in rows)),
                       "languages": dict(Counter(r["language"] for r in rows)),
                       "categories": dict(Counter(r["category"] for r in rows)),
                       "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
    manifest = {"seed": args.seed, "format": "concierge-chat-v1", "splits": stats}
    args.output.mkdir(parents=True, exist_ok=True)
    (args.output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
