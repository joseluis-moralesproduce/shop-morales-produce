#!/usr/bin/env python3
"""Checks that every English page and its Spanish twin under /es/ still match.

    python3 scripts/check-es.py            # all pages; exits 1 if a twin is out of step
    python3 scripts/check-es.py --words    # also lists text still identical in both (maybe untranslated)

For each page it checks:
  - the tags and their non-text attributes are the same (only the words differ),
  - both pages carry hreflang en/es/x-default links to the right URLs,
  - the top bar's language switch goes to the twin,
  - the Spanish page has lang="es", its own canonical and og:url,
  - sitemap.xml lists both (except pages marked noindex).
"""
import os
import re
import sys
from html.parser import HTMLParser

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "fresh_for_less_website_v11_complete")
SITE = "https://freshforlessnm.com"
PAGES = ["", "about/", "family/jose-luis-sr/", "family/jl/", "family/lu/", "family/cris/", "family/tio-jorge/",
         "chile/", "produce/", "shop/", "shop/thanks/", "visit/", "wholesale/", "shipping/"]
# Attributes whose values are words (or language-specific links), so they may differ between twins.
TEXT_ATTRS = {"alt", "title", "aria-label", "placeholder", "content", "href", "lang", "hreflang", "value", "data-label", "data-ask"}
# Brand words, names and numbers that stay the same in both languages.
KEEP = re.compile(r"^[\d\s\W]*$|^(Fresh For Less|Morales Produce Co\., LLC|Bernalillo, NM( 87004)?|Chile|EULA|@fresh4lessnm|"
                  r"facebook\.com/fresh4lessnm|freshforlessnm\.com|\(505\) 717-5380|Tío Jorge|Hatch|Tonalá|La Michoacana|"
                  r"Santa Ana Star Casino|Google Maps|Apple Maps|Subtotal|Total|.*Sheriff's Posse Rd.*|.*Morales.*|.*\d:\d\d [ap]m.*)$")


class Page(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags, self.texts, self.links, self.stack = [], [], [], []
        self.lang = self.canonical = self.og_url = None
        self.noindex = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self.tags.append((tag, tuple(sorted((k, v) for k, v in attrs if k not in TEXT_ATTRS))))
        if tag == "html":
            self.lang = a.get("lang")
        if tag == "link" and a.get("rel") == "canonical":
            self.canonical = a.get("href")
        if tag == "link" and a.get("rel") == "alternate" and a.get("hreflang"):
            self.links.append(("alt", a["hreflang"], a.get("href")))
        if tag == "a" and a.get("hreflang"):
            self.links.append(("switch", a["hreflang"], a.get("href")))
        if tag == "meta" and a.get("property") == "og:url":
            self.og_url = a.get("content")
        if tag == "meta" and a.get("name") == "robots" and "noindex" in (a.get("content") or ""):
            self.noindex = True
        for k in ("alt", "title", "aria-label", "placeholder"):
            if a.get(k):
                self.texts.append(a[k].strip())
        self.stack.append(tag)

    def handle_endtag(self, tag):
        if self.stack and self.stack[-1] == tag:
            self.stack.pop()

    def handle_data(self, data):
        d = " ".join(data.split())
        if d and (not self.stack or self.stack[-1] not in ("style", "script")):
            self.texts.append(d)


def parse(path):
    p = Page()
    with open(path, encoding="utf-8") as f:
        p.feed(f.read())
    return p


def spanish_only(tag):
    # Tags only the Spanish twin has: the wholesale form's hidden lang field and og:locale es_US.
    return (tag[0] == "input" and ("name", "lang") in tag[1]) or (tag[0] == "meta" and ("property", "og:locale") in tag[1])


def main():
    words = "--words" in sys.argv
    with open(os.path.join(ROOT, "sitemap.xml"), encoding="utf-8") as f:
        sitemap = set(re.findall(r"<loc>([^<]+)</loc>", f.read()))
    problems = 0
    for page in PAGES:
        en_path, es_path = os.path.join(ROOT, page, "index.html"), os.path.join(ROOT, "es", page, "index.html")
        name = "/" + page
        if not os.path.exists(es_path):
            print(f"{name}: no Spanish twin at /es/{page}")
            problems += 1
            continue
        en, es = parse(en_path), parse(es_path)
        out = []
        es_tags = [t for t in es.tags if not spanish_only(t)]
        if en.tags != es_tags:
            for i, (a, b) in enumerate(zip(en.tags, es_tags)):
                if a != b:
                    out.append(f"markup differs at tag #{i}: en <{a[0]} {dict(a[1])}> / es <{b[0]} {dict(b[1])}>")
                    break
            else:
                out.append(f"markup differs: {len(en.tags)} tags in English, {len(es_tags)} in Spanish")
        en_url, es_url = f"{SITE}/{page}", f"{SITE}/es/{page}"
        alts = {("alt", "en", en_url), ("alt", "es", es_url), ("alt", "x-default", en_url)}
        for label, p in (("English", en), ("Spanish", es)):
            missing = alts - set(p.links)
            if missing:
                out.append(f"{label} page lacks hreflang " + ", ".join(f"{h}={u}" for _, h, u in sorted(missing)))
        if ("switch", "es", f"/es/{page}") not in en.links:
            out.append(f"English page's language switch should go to /es/{page}")
        if ("switch", "en", f"/{page}") not in es.links:
            out.append(f"Spanish page's language switch should go to /{page}")
        if es.lang != "es":
            out.append('Spanish page needs <html lang="es">')
        if es.canonical != es_url or es.og_url != es_url:
            out.append(f"Spanish page's canonical and og:url should be {es_url}")
        if not en.noindex:
            for u in (en_url, es_url):
                if u not in sitemap:
                    out.append(f"sitemap.xml lacks {u}")
        for line in out:
            print(f"{name}: {line}")
        problems += len(out)
        if words:
            same = sorted(t for t in set(en.texts) & set(es.texts) if not KEEP.match(t))
            for t in same:
                print(f"{name}: same in both (untranslated?): {t[:120]}")
    print("All twins match." if not problems else f"{problems} problem(s).")
    sys.exit(1 if problems else 0)


if __name__ == "__main__":
    main()
