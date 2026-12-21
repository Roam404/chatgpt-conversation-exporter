from pathlib import Path
from tempfile import TemporaryDirectory
from base64 import b64decode, b64encode
import argparse
import json
import re
from urllib.parse import quote

import pymupdf
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
DRAFTS = ROOT / "drafts"
SCRIPTS = ["extract.js", "scope.js", "print-theme.js", "fonts.js", "archive.js", "snapshot.js", "markdown.js", "export.js"]


def legacy_turn(index, role, content):
    return (
        f'<article data-testid="conversation-turn-{index}">'
        f'<div data-message-author-role="{role}">{content}</div></article>'
    )


def open_fixture(browser, markup, name, assets=None):
    page = browser.new_page(viewport={"width": 960, "height": 510})
    url = "https://chatgpt.com/c/" + name
    page.route(url, lambda route: route.fulfill(
        body=markup, content_type="text/html; charset=utf-8"
    ))
    def serve_asset(route):
        mime, payload = assets[route.request.url]
        route.fulfill(body=payload, content_type=mime)

    for address in assets or {}:
        page.route(address, serve_asset)
    page.goto(url)
    page.evaluate("window.chrome.runtime = {sendMessage: () => new Promise(resolve => { window.resolveSnapshot = resolve })}")
    for script in SCRIPTS:
        page.add_script_tag(path=ROOT / script)
    return page


def export_page(page, transform=lambda archive: archive, before_capture=lambda page: None, options=None):
    cdp = page.context.new_cdp_session(page)
    page.evaluate("options => { window.exportResult = null; ChatGPTConversationExporter.run(location.href, 'html', options).then(result => { window.exportResult = result }) }", options or {})
    while not (result := page.evaluate("window.exportResult")):
        page.wait_for_function("Boolean(window.resolveSnapshot || window.exportResult)")
        if page.evaluate("!!window.resolveSnapshot"):
            before_capture(page)
            archive = cdp.send("Page.captureSnapshot", {"format": "mhtml"})["data"]
            page.evaluate("(archive) => { const reply = window.resolveSnapshot; delete window.resolveSnapshot; reply({archive}); }", transform(archive))
    return result


def save_html(page, path, count, transform=lambda archive: archive, before_capture=lambda page: None):
    with page.expect_download() as download:
        result = export_page(page, transform, before_capture)
        assert result["ok"] and result["count"] == count, result
    download.value.save_as(path)
    return result


def save_markdown(page, path, count):
    with page.expect_download() as download:
        result = page.evaluate("ChatGPTConversationExporter.run(location.href, 'md')")
        assert result["ok"] and result["count"] == count, result
    assert download.value.suggested_filename.endswith(".md")
    download.value.save_as(path)
    return result


def assert_dark_text(pdf, text):
    colors = [
        span["color"]
        for sheet in pdf
        for block in sheet.get_text("dict")["blocks"] if "lines" in block
        for line in block["lines"]
        for span in line["spans"] if text in span["text"]
    ]
    assert colors and all(max(color >> 16, (color >> 8) & 255, color & 255) < 100 for color in colors), colors


def platform_fonts(page, selector):
    cdp = page.context.new_cdp_session(page)
    cdp.send("DOM.enable")
    cdp.send("CSS.enable")
    root = cdp.send("DOM.getDocument")["root"]["nodeId"]
    node = cdp.send("DOM.querySelector", {"nodeId": root, "selector": selector})["nodeId"]
    return cdp.send("CSS.getPlatformFontsForNode", {"nodeId": node})["fonts"]


def font_resources(browser, temp):
    bundle = json.loads((ROOT / "vendor" / "katex-woff2.json").read_text(encoding="utf-8"))
    data = b64decode(bundle["fonts"]["katex_math|400|italic"])
    exact_url = "https://chatgpt.com/assets/math-exact"
    lost_url = "https://chatgpt.com/assets/math-fallback"
    markup = f"""<!doctype html><meta charset="utf-8"><style>
    @font-face {{font-family:"Original archive font";font-style:italic;src:url("{exact_url}") format("woff2")}}
    @font-face {{font-family:KaTeX_Math;font-style:italic;src:url("{lost_url}") format("woff2")}}
    #exact{{font:italic 32px "Original archive font",serif}}
    #fallback{{font:italic 32px KaTeX_Math,serif}}
    </style><main id="thread">"""
    markup += legacy_turn(1, "user", '<p id="exact">PE</p>')
    markup += legacy_turn(2, "assistant", '<p id="fallback">PB</p>')
    page = open_fixture(browser, markup + "</main>", "fonts",
                        {url: ("font/woff2", data) for url in (exact_url, lost_url)})
    page.evaluate("document.fonts.ready.then(() => true)")
    original = {selector: platform_fonts(page, selector) for selector in ("#exact", "#fallback")}
    assert all(glyphs and glyphs[0]["isCustomFont"] for glyphs in original.values()), original
    page.evaluate("""({bundle, lost}) => {
      const send = chrome.runtime.sendMessage;
      const request = window.fetch;
      chrome.runtime.sendMessage = msg => msg.type === 'read-bundled-math-fonts' ? Promise.resolve(bundle) : send(msg);
      window.recoveredFontUrls = [];
      window.fetch = (url, options) => {
        window.recoveredFontUrls.push(String(url));
        return url === lost ? Promise.reject(new Error("Font unavailable")) : request(url, options);
      };
    }""", {"bundle": bundle, "lost": lost_url})

    def omit_fonts(archive):
        boundary = "--" + re.search(r'boundary="([^"]+)"', archive)[1]
        parts = archive.split(boundary)
        return boundary.join(part for part in parts if not any(
            f"Content-Location: {url}" in re.split(r"\r?\n\r?\n", part, 1)[0]
            for url in (exact_url, lost_url)
        ))

    path = temp / "fonts.html"
    result = save_html(page, path, 2, omit_fonts)
    assert set(page.evaluate("window.recoveredFontUrls")) == {exact_url, lost_url}
    assert "内置 KaTeX" in result["message"]
    page.context.set_offline(True)
    page.goto(path.as_uri())
    page.evaluate("document.fonts.ready.then(() => true)")
    for selector in original:
        assert platform_fonts(page, selector) == original[selector], selector
    assert "data:," not in path.read_text(encoding="utf-8")
    page.close()
    print("Recovered web fonts and bundled KaTeX fallback use the original platform glyphs offline.", flush=True)


def archive_contents(browser, temp):
    url = "https://example.org"
    svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="#0a8"/></svg>'
    themed_svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40" style="color:#eee"><text fill="currentColor" x="4" y="20">Axis</text><path stroke="#438879" d="M4 25h60"/></svg>'
    independent_svg = themed_svg.replace("#eee", "#7a2448")
    percent_source = "data:image/svg+xml;charset=utf-8," + quote(themed_svg)
    base64_source = "data:image/svg+xml;base64," + b64encode(themed_svg.encode()).decode()
    fixed_source = "data:image/svg+xml;charset=utf-8," + quote(independent_svg)
    assets = {
        url + "/picture.svg": ("image/svg+xml", svg),
        url + "/widget": ("text/html", '<p>Cross-origin chart label</p>'),
        url + "/style.css": ("text/css", f'p{{font-weight:700;background-image:url("{url}/picture.svg")}}'),
        url + "/missing.png": ("text/plain", "not an image"),
    }
    user = legacy_turn(1, "user", "<p>Question with selectable text</p>")
    assistant = legacy_turn(2, "assistant", f"""
        <section data-theme="dark"><p>回答文字，保存中文和原始排版。</p>
        <p>Nested offline print text</p>
        <img src="{percent_source}" alt="Themed percent SVG">
        <img src="{base64_source}" alt="Themed base64 SVG">
        <img src="{fixed_source}" alt="Independent SVG"></section>
        <table><tr><th>Term</th><th>Value</th></tr><tr><td>A</td><td>10</td></tr></table>
        <pre><code>print(123)</code></pre>
        <math><mfrac><mi>x</mi><mi>y</mi></mfrac></math>
        <a href="/reference?q=copy">Reference</a>
        <img src="{url}/picture.svg" alt="Illustration">
        <img src="{url}/missing.png" alt="Missing test">
        <iframe src="{url}/widget"></iframe><x-chart></x-chart>
        <canvas width="40" height="30"></canvas>
        <input type="range" value="10">
    """)
    markup = f"""<!doctype html><meta charset="utf-8"><title>Archive test</title>
    <style>
      body{{background:white;color:#222}}
      [data-theme=dark]{{color:#eee;background:#181820}}
      [data-theme=light]{{color:#222;background:white}}
    </style>
    <link rel="stylesheet" href="{url}/style.css">
    <aside>UNRELATED_SIDEBAR</aside><main id="thread">{user}{assistant}</main>
    <script>
      const host=document.querySelector('x-chart');
      host.attachShadow({{mode:'open'}}).innerHTML='<style>b{{color:green}}</style><b>Shadow markup</b>';
      const c=document.querySelector('canvas').getContext('2d');
      c.fillStyle='#d20'; c.fillRect(0,0,40,30);
      document.querySelector('input').value=74;
    </script>"""
    page = open_fixture(browser, markup, "archive", assets)
    path = temp / "archive.html"
    result = save_html(page, path, 2)
    assert "图片无法内嵌" in result["message"] and "Canvas" in result["message"]
    assert page.locator("[data-chatgpt-snapshot], [data-chatgpt-snapshot-state]").count() == 0
    page.context.set_offline(True)
    page.goto(path.as_uri())
    assert page.get_by_text("Question with selectable text").is_visible()
    assert page.get_by_text("回答文字，保存中文和原始排版。").is_visible()
    assert page.locator("p").first.evaluate("(p)=>getComputedStyle(p).fontWeight") == "700"
    assert page.locator("p").first.evaluate("(p)=>getComputedStyle(p).backgroundImage").startswith('url("data:')
    assert page.locator("th").all_text_contents() == ["Term", "Value"]
    assert page.locator("pre").inner_text() == "print(123)"
    assert page.locator("math mfrac").count() == 1
    assert page.get_by_role("link", name="Reference").get_attribute("href").endswith("/reference?q=copy")
    assert page.get_by_alt_text("Illustration").evaluate("(i)=>i.complete && i.naturalWidth===80")
    assert page.frame_locator("iframe").get_by_text("Cross-origin chart label").is_visible()
    assert page.get_by_text("Shadow markup").is_visible()
    assert page.locator("input").input_value() == "74"
    assert page.locator("aside[role=note]").count() == 0
    assert page.get_by_text("图片无法内嵌").count() == 0
    assert page.locator("canvas, script:not([data-chatgpt-snapshot-print])").count() == 0
    assert page.get_by_text("UNRELATED_SIDEBAR").count() == 0
    themed = page.locator("[data-theme=dark]")
    assert themed.evaluate("(node) => getComputedStyle(node).color") == "rgb(238, 238, 238)"
    page.evaluate("dispatchEvent(new Event('beforeprint')); null")
    for name in ("Themed percent SVG", "Themed base64 SVG"):
        image = page.get_by_alt_text(name)
        svg_markup = image.evaluate("(img) => decodeURIComponent(img.src.split(',')[1])")
        assert "rgb(34, 34, 34)" in svg_markup and "#438879" in svg_markup
    assert page.get_by_alt_text("Independent SVG").get_attribute("src") == fixed_source
    page.evaluate("dispatchEvent(new Event('afterprint')); null")
    assert page.get_by_alt_text("Themed percent SVG").get_attribute("src") == percent_source
    assert page.get_by_alt_text("Themed base64 SVG").get_attribute("src") == base64_source
    with pymupdf.open(stream=page.pdf(format="A4"), filetype="pdf") as pdf:
        assert_dark_text(pdf, "Nested offline print text")
    assert themed.evaluate("(node) => getComputedStyle(node).color") == "rgb(238, 238, 238)"
    page.close()
    print("Offline HTML retains HTML, CSS, MathML, a cross-origin frame, shadow DOM and embedded images.", flush=True)


def virtual_history(browser, temp):
    markup = """
    <!doctype html><title>Virtual history</title><style>
      body{margin:0;overflow:hidden} #scroll{height:540px;overflow:auto;overflow-anchor:none;
                             display:flex;flex-direction:column-reverse}
      main{width:100%;position:relative;flex:none}
      article{position:absolute;left:0;right:0;height:117px}
    </style>
    <div id="scroll" data-app-action-timeline-scroll><main data-chatgpt-conversation-selection-target></main></div>
    <script>
      const scroller = document.getElementById("scroll");
      const stack = document.querySelector("main");
      let first = 7;
      let requested = false;
      let delayedMount = false;
      const total = 42, height = 117;
      stack.style.height = (total - first) * height + "px";

      function mount() {
        const start = Math.max(0, Math.floor((scroller.scrollHeight - scroller.clientHeight + scroller.scrollTop) / height) - 3);
        const end = Math.min(total - first, start + 13);
        stack.replaceChildren();
        for (let i = start; i < end; i++) {
          const key = "turn-" + (first + i);
          const node = document.createElement("article");
          node.dataset.turnKey = key;
          const message = document.createElement("div");
          message.dataset.contentSearchUnitKey = key + ":" + ((first + i) % 2 === 0 ? "user" : "assistant");
          message.textContent = "Visible message " + key;
          node.append(message);
          node.style.top = i * height + "px";
          // A viewport can span several groups and different wrapper depths.
          if ((first + i) % 3 === 0) {
            stack.append(node);
          } else {
            const group = document.createElement("section");
            group.className = "turn-group";
            group.style.marginTop = (first + i) * height + "px";
            group.style.position = "absolute";
            group.style.top = -(first + i) * height + "px";
            group.style.width = "100%";
            group.append(node);
            stack.append(group);
          }
        }
        if (!requested && scroller.scrollTop <= scroller.clientHeight - scroller.scrollHeight + 1) {
          requested = true;
          setTimeout(() => {
            first = 0;
            stack.style.height = total * height + "px";
            mount();
          }, 320);
        }
      }
      scroller.addEventListener("scroll", () => {
        if (!delayedMount && first === 0 && scroller.scrollTop > scroller.clientHeight - scroller.scrollHeight + 10) {
          delayedMount = true;
          // The virtual list briefly exposes a disjoint set of turns during an update.
          stack.replaceChildren();
          const turn = document.createElement("article");
          turn.dataset.turnKey = "turn-41";
          stack.append(turn);
          setTimeout(mount, 350);
          return;
        }
        mount();
      });
      mount();
    </script>"""
    page = open_fixture(browser, markup, "virtual")
    assert page.locator("[data-turn-key]").count() < 42
    page.evaluate("""() => {
      const extract = ChatGPTConversationExporter.extract;
      window.scanCount = 0;
      ChatGPTConversationExporter.extract = (options) => {
        window.scanCount++;
        return extract(options);
      };
    }""")
    named_batches = []

    def remount_once(page):
        keys = page.locator('[data-chatgpt-snapshot^="turn:"]').evaluate_all(
            "(nodes) => nodes.map(node => node.getAttribute('data-chatgpt-snapshot'))"
        )
        named_batches.append(keys)
        if len(named_batches) != 1:
            return
        page.evaluate("""() => {
          const before = document.querySelector('[data-chatgpt-snapshot^="turn:"]');
          const after = before.cloneNode(true);
          after.removeAttribute("data-chatgpt-snapshot");
          for (const node of after.querySelectorAll("[data-chatgpt-snapshot-message]")) {
            node.removeAttribute("data-chatgpt-snapshot-message");
          }
          before.replaceWith(after);
        }""")

    path = temp / "virtual.html"
    save_html(page, path, 42, before_capture=remount_once)
    assert named_batches[0] == named_batches[1]
    assert page.evaluate("window.scanCount") == 1
    assert page.evaluate("document.getElementById('scroll').scrollTop") == 0
    markdown = temp / "virtual.md"
    save_markdown(page, markdown, 42)
    assert page.evaluate("window.scanCount") == 2
    expected = [f"Visible message turn-{i}" for i in range(42)]
    lines = markdown.read_text(encoding="utf-8").splitlines()
    assert [line for line in lines if line.startswith("Visible message turn-")] == expected
    subset = temp / "subset.html"
    with page.expect_download() as download:
        result = export_page(page, options={"rounds": "1, 10-11, 21", "answersOnly": True})
        assert result["ok"] and result["count"] == 4, result
    download.value.save_as(subset)
    page.context.set_offline(True)
    page.goto(subset.as_uri())
    assert page.locator("article").evaluate_all("(nodes) => nodes.every(n => n.offsetHeight < 60)")
    toc = page.locator("details[data-export-toc]")
    toc.locator("summary").click()
    assert toc.locator("a").all_text_contents() == [f"第 {n} 轮" for n in (1, 10, 11, 21)]
    assert page.locator("article").all_text_contents() == [expected[i] for i in (1, 19, 21, 41)]
    assert page.locator("[data-chatgpt-snapshot-message]").count() == 0
    page.goto(path.as_uri())
    toc.locator("summary").click()
    assert toc.locator("a").count() == 21
    assert toc.locator("a").nth(9).inner_text() == "第 10 轮 · Visible message turn-18"
    toc.locator("a").nth(9).click()
    page.wait_for_function("document.querySelector(':target')?.textContent === 'Visible message turn-18'")
    assert not toc.evaluate("node => node.open")
    toc.locator("summary").click()
    page.emulate_media(media="print")
    assert toc.is_hidden()
    assert page.locator("section.turn-group > article").count() == 28
    assert page.locator("section.turn-group").evaluate_all(
        "(groups) => groups.every(g => parseFloat(getComputedStyle(g).marginTop) <= 48)")
    assert page.locator("article").all_text_contents() == expected
    assert page.locator("article").last.is_visible()
    with pymupdf.open(stream=page.pdf(format="A4"), filetype="pdf") as pdf:
        assert len(pdf) > 1
        lines = [line for sheet in pdf for line in sheet.get_text().splitlines()
                 if line.startswith("Visible message turn-")]
        assert lines == expected, lines
    page.close()
    print("HTML, printed PDF, and Markdown all retain the same 42 virtualized turns.", flush=True)


def scroll_recovery(browser, temp):
    markup = """
    <!doctype html><style>
    body{margin:0;overflow:hidden}
    #scroll{height:260px;overflow:auto;overflow-anchor:none}
    main{position:relative}
    article{height:105px}
    </style>
    <div id="scroll" data-app-action-timeline-scroll><main data-chatgpt-conversation-selection-target></main></div>
    <script>
    const mode = "__MODE__";
    const scroller = document.getElementById("scroll");
    const thread = document.querySelector("main");
    const height = 105, total = 32;
    window.loadRestarts = 0;
    window.rewinds = 0;
    let pending = false, resolved = false, timer;

    function turnFor(i) {
      const turn = document.createElement("article");
      turn.dataset.turnKey = "turn-" + i;
      const message = document.createElement("div");
      message.dataset.contentSearchUnitKey = turn.dataset.turnKey + (i % 2 ? ":assistant" : ":user");
      message.textContent = "Message " + i;
      turn.append(message);
      return turn;
    }

    function mountWindow() {
      const start = Math.max(0, Math.floor(scroller.scrollTop / height) - 2);
      thread.replaceChildren();
      for (let i = start; i < Math.min(start + 8, total); i++) {
        const turn = turnFor(i);
        Object.assign(turn.style, { position: "absolute", top: (i * height) + "px" });
        thread.append(turn);
      }
    }

    if (mode === "late-prefix") {
      for (let i = 2; i < total; i++) thread.append(turnFor(i));
      scroller.addEventListener("scroll", () => {
        if (!resolved && scroller.scrollTop >= 500) {
          resolved = true;
          thread.prepend(turnFor(0), turnFor(1));
        }
      });
    } else {
      thread.style.height = (height * total) + "px";
      mountWindow();
      scroller.addEventListener("scroll", () => {
        if (resolved || (!pending && scroller.scrollTop < 500)) {
          mountWindow();
          return;
        }
        if (pending && mode === "rewind" && scroller.scrollTop < 500) {
          window.rewinds++;
          resolved = true;
          mountWindow();
          return;
        }
        if (!pending) {
          pending = true;
          thread.replaceChildren(turnFor(99));
        } else {
          window.loadRestarts++;
        }
        if (mode === "slow-window") {
          clearTimeout(timer);
          timer = setTimeout(() => {
            resolved = true;
            mountWindow();
          }, 4150);
        }
      });
    }
    </script>
    """
    for mode in ["late-prefix", "slow-window", "rewind"]:
        page = open_fixture(browser, markup.replace("__MODE__", mode), mode)
        captured = []

        def record_keys(page):
            captured.extend(page.locator('[data-chatgpt-snapshot^="turn:"]').evaluate_all(
                "(nodes) => nodes.map(n => n.getAttribute('data-chatgpt-snapshot'))"
            ))

        path = temp / (mode + ".html")
        save_html(page, path, 32, before_capture=record_keys)
        assert len(captured) == len(set(captured)) == 32, (mode, captured)
        assert page.evaluate("window.loadRestarts") == 0, mode
        assert page.evaluate("window.rewinds") == int(mode == "rewind"), mode
        page.context.set_offline(True)
        page.goto(path.as_uri())
        assert page.locator("article").all_text_contents() == [f"Message {i}" for i in range(32)], mode
        page.close()
    print("Late history, a slow virtual list, and a single rewind all retain the full order without duplicate captures.", flush=True)


def lazy_image(browser, temp):
    url = "https://chatgpt.com/lazy-archive-test.svg"
    svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" /></svg>'
    markup = (
        '<!doctype html><main>' + legacy_turn(1, "user", "Show image") +
        legacy_turn(2, "assistant", f'<p>Long response</p><div style="height:2800px"></div>'
                                    f'<img loading="lazy" src="{url}" width="40" height="30" alt="Lazy illustration">') +
        "</main>"
    )
    page = open_fixture(browser, markup, "lazy-image", {url: ("image/svg+xml", svg)})
    image = page.get_by_alt_text("Lazy illustration")
    assert image.evaluate("(img) => !img.complete")
    path = temp / "lazy.html"
    result = save_html(page, path, 2)
    assert "图片无法内嵌" not in result["message"], result
    assert image.get_attribute("loading") == "lazy"
    page.context.set_offline(True)
    page.goto(path.as_uri())
    assert page.get_by_alt_text("Lazy illustration").evaluate("(img) => img.complete && img.naturalWidth === 40")
    page.close()
    print("Off-screen lazy images are embedded and the original loading attribute is restored.", flush=True)


def update_checks(browser):
    page = browser.new_page()
    page.add_init_script("""window.calls = 0;
        window.cache = {};
        window.chrome = window.chrome || {};
        const event = {addListener() {}};
        Object.assign(chrome, {
          alarms: {onAlarm: event},
          storage: {local: {get: async () => cache, set: async value => Object.assign(cache, value)}},
          runtime: {onInstalled: event, onStartup: event, onMessage: event,
                    getManifest: () => ({version:"1.2.1"}),
                    sendMessage: async ({force}) => force ? checkUpdates(true) : {failed:true}}
        });
        window.fetch = async endpoint => {
          calls++;
          if (endpoint.startsWith("https://raw.githubusercontent.com/")) {
            if (calls === 1) return {ok:true, json:async () => ({version:"1.10.0"})};
            throw new TypeError();
          }
          const name = "chatgpt-conversation-exporter-1.10.0.zip";
          const url = "https://github.com/Roam404/chatgpt-conversation-exporter/releases/download/v1.10.0/" + name;
          return {ok:true, json: async () => ({tag_name:"v1.10.0",
            assets:[{name, browser_download_url: calls === 3 ? url : "https://example.org/invalid"}]})};
        };""")
    page.goto((ROOT / "popup.html").as_uri())
    assert not page.inner_text("#update")
    page.add_script_tag(path=ROOT / "background.js")
    page.click("#check")
    link = page.locator("#update a")
    assert link.get_attribute("href", timeout=3000).endswith("/chatgpt-conversation-exporter-1.10.0.zip")
    assert page.evaluate("checkUpdates().then(() => calls)") == 1
    page.click("#check")
    assert page.evaluate("calls") == 3 and "检查失败" not in page.inner_text("#update")
    page.click("#check")
    assert "发布附件异常" in page.inner_text("#update")
    assert page.evaluate("checkUpdates().then(() => calls)") == 5
    assert page.evaluate("cache.release.checked -= 901000; checkUpdates().then(() => calls)") == 7
    page.evaluate("window.fetch = async () => new Response(null,{status:429}); void 0")
    page.click("#check")
    assert "限流" in page.inner_text("#update")
    assert link.get_attribute("href").startswith("https://github.com/Roam404/")
    assert not page.evaluate("isNewer('1.2.1') || isNewer('1.1.9')")
    page.evaluate("window.fetch = async () => { throw new Error() }; void 0")
    page.click("#check")
    assert "检查失败" in page.inner_text("#update")
    page.close()
    print("Update checks, caching, version ordering and failure handling passed.", flush=True)


def archive_source(browser):
    page = browser.new_page()
    page.add_script_tag(content="""const probe = {captures: 0, afterUrl: null};
    Object.defineProperty(window, "chrome", {value: {
      tabs: {query: async () => [{id: 1, url: probe.activeUrl}]},
      pageCapture: {saveAsMHTML(options, callback) {
        probe.captures++;
        if (probe.afterUrl) probe.activeUrl = probe.afterUrl;
        callback(new Blob(["MHTML"]));
      }},
      alarms: {onAlarm: {addListener() {}}},
      runtime: {onInstalled: {addListener() {}}, onStartup: {addListener() {}},
                onMessage: {addListener(listener) { probe.listener = listener; }}}
    }});""")
    page.add_script_tag(path=ROOT / "background.js")
    result = page.evaluate("""async () => {
      const sourceUrl = "https://chatgpt.com/c/target";
      const otherUrl = "https://chatgpt.com/c/previous";
      const sender = {frameId: 0, url: otherUrl, tab: {id: 1, windowId: 2}};
      const capture = () => new Promise(resolve =>
        probe.listener({type: "archive-conversation-dom", sourceUrl}, sender, resolve));
      probe.activeUrl = sourceUrl;
      const same = await capture();
      probe.activeUrl = otherUrl;
      const changedBefore = await capture();
      probe.activeUrl = sourceUrl;
      probe.afterUrl = otherUrl;
      const changedDuring = await capture();
      return {same, changedBefore, changedDuring, captures: probe.captures};
    }""")
    assert result["same"] == {"archive": "MHTML"}, result
    for stage in ["changedBefore", "changedDuring"]:
        assert "切换了对话" in result[stage]["error"], result
    assert result["captures"] == 2, result
    page.close()
    print("The archive uses the live source URL and rejects actual navigation.", flush=True)


def markdown_content(browser, temp):
    image = "https://chatgpt.com/markdown-demo.svg"
    svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" /></svg>'
    local_image = "data:image/svg+xml," + quote(svg)
    markup = (
        "<!doctype html><title>ChatGPT - Markdown 导出示例</title><main>" +
        legacy_turn(1, "user", '<div style="white-space: pre-wrap">介绍一下 Markdown 导出。\n保留代码和公式。</div>') +
        legacy_turn(2, "assistant", f"""
        <div><h2>导出示例</h2>
        <p><strong>加粗</strong>、<em>斜体</em>和<a href="/docs/page">参考链接</a>。</p>
        <p>行内代码 <code>sum</code>，文本价格 $10。</p>
        <p>行内公式 <span class="katex"><math><semantics><mi>x</mi>
        <annotation encoding="application/x-tex">x^2</annotation></semantics></math>
        <span aria-hidden="true">DUPLICATE_MATH</span></span>。</p>
        <div class="katex-display"><math><semantics><mi>x</mi>
        <annotation encoding="application/x-tex">a^2 + b^2 = c^2</annotation></semantics></math></div>
        <blockquote><p>这是一段引用。</p></blockquote>
        <ul><li>第一项<ol start="3"><li>嵌套列表</li></ol></li><li>第二项</li></ul>
        <pre><code class="language-python">print("hello")
```
</code></pre>
        <table><tr><th>项目</th><th>值</th></tr><tr><td>甲|乙</td><td>1</td></tr></table>
        <p>无 TeX 源码的公式 <math><mfrac><mn>1</mn><mi>x</mi></mfrac></math>。</p>
        <p><img src="{image}" alt="外链插图"></p>
        <p><img src="{local_image}" alt="临时插图"></p>
        <p><a href="javascript:void(0)">禁用的链接</a></p>
        <button>UI_COPY</button><span hidden>HIDDEN_CONTENT</span>
        </div>
        """) + "</main>"
    )
    page = open_fixture(browser, markup, "markdown-content", {image: ("image/svg+xml", svg)})
    page.evaluate("""() => { chrome.runtime.sendMessage = () => { throw new Error("Unexpected archive"); }; }""")
    path = temp / "markdown-example.md"
    result = save_markdown(page, path, 2)
    for notice in ["没有可用的 LaTeX", "图片使用原链接", "图片仅保留说明"]:
        assert notice in result["message"], result
    text = path.read_text(encoding="utf-8")
    for expected in [
        "# Markdown 导出示例\n\n## 用户", "导出。\\\n保留代码和公式。", "## ChatGPT\n\n#### 导出示例",
        "**加粗**、*斜体*和[参考链接](<https://chatgpt.com/docs/page>)。",
        "`sum`", r"\$10", "$x^2$", "$$\na^2 + b^2 = c^2\n$$",
        "> 这是一段引用。", "- 第一项\n\n  3. 嵌套列表\n- 第二项",
        '````python\nprint("hello")\n```\n````',
        "| 项目 | 值 |\n| --- | --- |\n| 甲\\|乙 | 1 |", "(1)/(x)",
        f"![外链插图](<{image}>)", "（图片：临时插图）", "禁用的链接",
    ]:
        assert expected in text, (expected, text)
    assert not any(value in text for value in ["DUPLICATE_MATH", "HIDDEN_CONTENT", "UI_COPY", "javascript:", "data:image"])
    page.close()
    print("Markdown retains code, equations, tables, nested lists, and safe image references.", flush=True)

def compact_selection(browser, temp):
    markup = "<main>" + "".join(
        '<section style="padding-top:35px"><article style="min-height:80px" '
        f'data-testid="conversation-turn-{i}"><div data-message-author-role="user">Q{i}</div>'
        f'<div data-message-author-role="assistant">A{i}</div></article></section>'
        for i in range(1, 5)
    ) + "</main>"
    page = open_fixture(browser, markup, "compact")
    with page.expect_download() as download:
        result = export_page(page, options={"rounds": "1,4"})
        assert result["ok"] and result["count"] == 4, result
    path = temp / "compact.html"
    download.value.save_as(path)
    page.goto(path.as_uri())
    for medium in ("screen", "print"):
        page.emulate_media(media=medium)
        gap = page.locator("[data-message-author-role]").evaluate_all(
            "(nodes) => nodes[2].getBoundingClientRect().top - nodes[1].getBoundingClientRect().bottom")
        print(medium, "gap", gap, flush=True)
        assert 0 <= gap <= 32, gap
        assert page.locator("main section").count() == 2
    page.close()


def selection(browser, temp):
    markup = "<main>" + "".join(
        f'<article data-testid="conversation-turn-{i}">'
        f'<div data-message-author-role="user">Question{i}</div>'
        f'<div data-message-author-role="assistant">Answer{i}</div></article>'
        for i in range(1, 5)
    ) + "</main>"
    page = open_fixture(browser, markup, "selection")
    options = {"rounds": "3-4，1,3", "answersOnly": True}
    for fmt in ["md", "html"]:
        with page.expect_download() as download:
            result = export_page(page, options=options) if fmt == "html" else page.evaluate(
                "opts => ChatGPTConversationExporter.run(location.href, 'md', opts)", options)
            assert result["ok"] and result["count"] == 3, result
        path = temp / ("selection." + fmt)
        download.value.save_as(path)
        text = path.read_text(encoding="utf8")
        assert "Question" not in text and re.findall(r"Answer[0-9]", text) == ["Answer1", "Answer3", "Answer4"]
    for invalid in ["4-2", "5"]:
        result = page.evaluate("rounds => ChatGPTConversationExporter.run(location.href, 'md', {rounds})", invalid)
        assert not result["ok"], result
    result = page.evaluate("""async () => {
        const original = Element.prototype.attachShadow;
        let panel;
        Element.prototype.attachShadow = function(opts) { return panel = original.call(this, opts); };
        const task = ChatGPTConversationExporter.run(location.href, 'md');
        Element.prototype.attachShadow = original;
        panel.querySelector('button').click();
        return await task;
    }""")
    assert not result["ok"] and "取消" in result["message"], result
    assert not page.evaluate("ChatGPTConversationExporter.running")
    page.close()
    print("Selection, range validation and cancellation passed.", flush=True)


def errors(browser):
    turns = legacy_turn(1, "user", "First") + legacy_turn(3, "assistant", "Last")
    page = open_fixture(browser, "<main>" + turns + "</main>", "missing-turn")
    result = export_page(page)
    assert not result["ok"] and "轮次编号有缺口" in result["message"], result
    page.close()
    markup = """<!doctype html><ol data-conversation-transcript>
    <li data-message-role="user" style="height:95px"><div data-transcript-spacer aria-hidden="true"></div></li>
    <li data-message-role="assistant">A late turn</li></ol>"""
    page = open_fixture(browser, markup, "unloaded-transcript")
    result = page.evaluate("ChatGPTConversationExporter.run(location.href)")
    assert not result["ok"] and "仍未加载完成" in result["message"], result
    page.close()


def blank_reply(browser):
    user = legacy_turn(1, "user", "First")
    assistant = legacy_turn(2, "assistant", '<button aria-label="Copy">Copy</button>')
    page = open_fixture(browser, "<main>" + user + assistant + "</main>", "blank-reply")
    result = page.evaluate("ChatGPTConversationExporter.run(location.href)")
    assert not result["ok"] and "仍未加载完成" in result["message"], result
    page.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run the extension's browser regression tests.")
    browser_choice = parser.add_mutually_exclusive_group()
    browser_choice.add_argument("--channel", help="Installed Chromium channel, such as msedge or chrome.")
    browser_choice.add_argument("--browser-executable", type=Path, help="Path to a Chromium browser executable.")
    args = parser.parse_args()
    launch_options = {}
    if args.channel:
        launch_options["channel"] = args.channel
    if args.browser_executable:
        launch_options["executable_path"] = args.browser_executable

    DRAFTS.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=DRAFTS) as directory, sync_playwright() as playwright:
        browser = playwright.chromium.launch(**launch_options)
        update_checks(browser)
        compact_selection(browser, Path(directory))
        selection(browser, Path(directory))
        archive_contents(browser, Path(directory))
        font_resources(browser, Path(directory))
        virtual_history(browser, Path(directory))
        scroll_recovery(browser, Path(directory))
        lazy_image(browser, Path(directory))
        archive_source(browser)
        markdown_content(browser, Path(directory))
        errors(browser)
        blank_reply(browser)
        browser.close()
