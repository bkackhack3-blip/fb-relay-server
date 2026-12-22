#!/usr/bin/env python3
"""Resolve a PUBLIC Facebook video link to its signed fbcdn playback URL.

No token and no login. Canonical video links (/videos/<id>, /reel/<id>,
watch?v=<id>) go through the public embed page; anything else is tried through
the video plugin page. Short /share/ links need a logged-in browser to expand,
so they usually fail here with a clear message.
"""
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en-US,en;q=0.9"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8", "replace")


def unescape(s):
    return (s.replace("\\u0025", "%").replace("\\u0026", "&")
             .replace("\\u003D", "=").replace("\\/", "/").replace('\\"', '"'))


def grab(html, key):
    m = re.search(r'\\?"' + key + r'\\?":\\?"(https:(?:[^"\\]|\\.)+?)\\?"', html)
    return unescape(m.group(1)) if m else None


def main():
    src = sys.argv[1].strip()
    out = {"hd": None, "sd": None, "dash": None, "error": None, "video_id": None}
    vid = None
    for pat in (r"/videos/(\d{6,})", r"/reel/(\d{6,})", r"[?&]v=(\d{6,})", r"/video\.php\?v=(\d{6,})"):
        m = re.search(pat, src)
        if m:
            vid = m.group(1)
            break
    out["video_id"] = vid
    pages = []
    if vid:
        pages.append("https://www.facebook.com/video/embed?video_id=" + vid)
    pages.append("https://www.facebook.com/plugins/video.php?href="
                 + urllib.parse.quote(src, safe="") + "&show_text=false&width=560")
    last_err = None
    for page in pages:
        try:
            html = fetch(page)
        except urllib.error.HTTPError as e:
            last_err = "HTTP %s from %s" % (e.code, "embed" if "embed" in page else "plugin")
            continue
        except Exception as e:  # noqa: BLE001
            last_err = str(e)
            continue
        hd = grab(html, "hd_src")
        sd = grab(html, "sd_src")
        m = re.search(r"<BaseURL>([^<]+)</BaseURL>", unescape(html))
        dash = m.group(1) if m else None
        if hd or sd or dash:
            out.update({"hd": hd, "sd": sd, "dash": dash})
            break
        if "غير متوفر" in html or "isn't available" in html or "not available" in html:
            last_err = "the video is not public (Facebook says the content is not available)"
    if not (out["hd"] or out["sd"] or out["dash"]) and not out["error"]:
        out["error"] = last_err or ("could not find a playback URL; if this is a /share/ link, open it once in a browser and use the full video URL instead")
    print(json.dumps(out))


if __name__ == "__main__":
    main()
