#!/usr/bin/env python3
"""Validate content/ JSON files (tracks, practice banks, code exercises, resources).

Usage: python3 scripts/validate-content.py [paths...]
With no args, validates everything under content/.
Exits non-zero on any error; prints a per-file OK/FAIL summary.
"""
import json, sys, glob, os

errors = []

def err(f, msg): errors.append(f"{f}: {msg}")

def check_quiz_questions(f, qs, where):
    if not isinstance(qs, list) or not qs:
        err(f, f"{where}: questions must be a non-empty list"); return
    for i, q in enumerate(qs):
        for k in ("prompt", "options", "answer"):
            if k not in q: err(f, f"{where}[{i}]: missing '{k}'")
        opts = q.get("options")
        if not isinstance(opts, list) or len(opts) < 2:
            err(f, f"{where}[{i}]: options must be a list of 2+")
        elif not isinstance(q.get("answer"), int) or not (0 <= q["answer"] < len(opts)):
            err(f, f"{where}[{i}]: answer index {q.get('answer')} out of range")
        if not str(q.get("prompt", "")).strip(): err(f, f"{where}[{i}]: empty prompt")

def check_track(f, d):
    for k in ("slug", "title", "domain", "lessons"):
        if k not in d: err(f, f"track missing '{k}'"); return
    slugs = set()
    for i, l in enumerate(d["lessons"]):
        for k in ("slug", "title", "body"):
            if not str(l.get(k, "")).strip(): err(f, f"lessons[{i}]: missing/empty '{k}'")
        if l.get("slug") in slugs: err(f, f"lessons[{i}]: duplicate slug '{l.get('slug')}'")
        slugs.add(l.get("slug"))
        if len(str(l.get("body", ""))) < 400: err(f, f"lessons[{i}] '{l.get('slug')}': body too short (<400 chars)")
    lesson_slugs = {l.get("slug") for l in d["lessons"]}
    for j, q in enumerate(d.get("quizzes", [])):
        if not str(q.get("title", "")).strip(): err(f, f"quizzes[{j}]: missing title")
        ls = q.get("lessonSlug")
        if ls and ls not in lesson_slugs: err(f, f"quizzes[{j}]: lessonSlug '{ls}' not a lesson in this track")
        check_quiz_questions(f, q.get("questions"), f"quizzes[{j}]")

def check_practice(f, d):
    banks = d if isinstance(d, list) else [d]
    for bi, b in enumerate(banks):
        if not str(b.get("domain", "")).strip(): err(f, f"banks[{bi}]: missing domain")
        if b.get("difficulty") not in (None, "beginner", "intermediate", "advanced"):
            err(f, f"banks[{bi}]: bad difficulty '{b.get('difficulty')}'")
        check_quiz_questions(f, b.get("questions"), f"banks[{bi}]")

def check_code(f, d):
    if not isinstance(d, list): err(f, "must be a list of exercises"); return
    slugs = set()
    for i, ex in enumerate(d):
        for k in ("slug", "title", "language", "prompt", "inputs", "solution"):
            if k not in ex: err(f, f"exercises[{i}]: missing '{k}'")
        if ex.get("slug") in slugs: err(f, f"exercises[{i}]: duplicate slug")
        slugs.add(ex.get("slug"))
        if not isinstance(ex.get("inputs"), list) or not ex.get("inputs"):
            err(f, f"exercises[{i}] '{ex.get('slug')}': inputs must be a non-empty list")
        if ex.get("difficulty") not in (None, "beginner", "intermediate", "advanced"):
            err(f, f"exercises[{i}]: bad difficulty")

def check_resources(f, d):
    groups = d if isinstance(d, list) else [d]
    for gi, g in enumerate(groups):
        if not str(g.get("domain", "")).strip(): err(f, f"groups[{gi}]: missing domain")
        for i, it in enumerate(g.get("items", [])):
            if not str(it.get("title", "")).strip(): err(f, f"groups[{gi}].items[{i}]: missing title")

KIND = {"tracks": check_track, "practice": check_practice, "code": check_code, "resources": check_resources}

paths = sys.argv[1:] or sorted(glob.glob("content/*/*.json"))
ok = 0
for p in paths:
    kind = os.path.basename(os.path.dirname(p))
    fn = KIND.get(kind)
    before = len(errors)
    try:
        d = json.load(open(p))
    except Exception as e:
        err(p, f"invalid JSON: {e}")
        continue
    if fn: fn(p, d)
    if len(errors) == before: ok += 1

print(f"{ok}/{len(paths)} files OK")
if errors:
    print("\n".join(errors[:80]))
    sys.exit(1)
