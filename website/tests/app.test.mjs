import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after } from "node:test";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { validateCatalog } from "../worker/downloads.mjs";

// Exercise the real component with the published fallback catalog. No browser,
// GitHub, provider or download network requests are made by these DOM tests.
const catalog = validateCatalog(
  JSON.parse(
    await readFile(
      new URL("../public/releases/fallback.json", import.meta.url),
      "utf8",
    ),
  ),
);
const output = new URL("../.test-build/app.mjs", import.meta.url);
await build({
  entryPoints: [new URL("../src/App.jsx", import.meta.url).pathname],
  outfile: output.pathname,
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
  jsx: "automatic",
  logLevel: "warning",
  plugins: [
    {
      name: "ignore-test-css",
      setup(builder) {
        builder.onResolve({ filter: /\.css$/ }, (args) => ({
          path: args.path,
          namespace: "test-css",
        }));
        builder.onLoad({ filter: /.*/, namespace: "test-css" }, () => ({
          contents: "",
          loader: "js",
        }));
      },
    },
  ],
});
const dom = new JSDOM(
  '<!doctype html><html><head><link rel="canonical" href="https://opsdeck.flyfish.group/"></head><body></body></html>',
  {
    url: "https://opsdeck.test/",
    pretendToBeVisual: true,
  },
);
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "PopStateEvent",
]) {
  Object.defineProperty(globalThis, key, {
    value: key === "window" ? dom.window : dom.window[key],
    configurable: true,
    writable: true,
  });
}
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(
  dom.window,
);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(
  dom.window,
);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import(output.href);
after(() => dom.window.close());
const json = (value) =>
  new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
  });
const flush = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, 25)));

async function mount(t, route = "/", fetcher = async () => json(catalog)) {
  dom.reconfigure({ url: "https://opsdeck.test" + route });
  document.body.innerHTML = '<div id="test-root"></div>';
  const scrolls = [],
    calls = [];
  window.scrollTo = (options) => scrolls.push({ window: true, options });
  window.HTMLElement.prototype.scrollIntoView = function (options) {
    scrolls.push({ id: this.id, options });
  };
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { async writeText() {} },
  });
  globalThis.fetch = async (...args) => {
    calls.push(args[0]);
    return fetcher(...args);
  };
  const root = createRoot(document.getElementById("test-root"));
  t.after(async () => {
    await act(() => root.unmount());
  });
  await act(() => root.render(createElement(App)));
  await flush();
  return { scrolls, calls };
}
async function click(element) {
  assert(element, "interactive element exists");
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  await flush();
}
async function key(element, key) {
  const event = new window.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  await act(() => element.dispatchEvent(event));
  await flush();
  return event;
}
const byText = (selector, text) =>
  [...document.querySelectorAll(selector)].find((element) =>
    element.textContent.includes(text),
  );
const download = () => document.querySelector(".download-button");
const selectedFile = () =>
  catalog.packages.find(
    (file) => file.name === download()?.getAttribute("download"),
  );
function stableTestCatalog() {
  // A structurally valid, deliberately misrouted TEST response. This does not
  // create or claim the existence of a stable GitHub release.
  const value = structuredClone(catalog),
    old = value.tag;
  value.channel = "stable";
  value.tag = "v" + value.version;
  value.releaseUrl = value.releaseUrl.replace(old, value.tag);
  for (const item of [...value.packages, ...value.metadata]) {
    item.downloadUrl = item.downloadUrl.replace(old, value.tag);
    item.githubUrl = item.githubUrl.replace(old, value.tag);
  }
  for (const item of value.builds) item.distribution.ready = true;
  return validateCatalog(value);
}
function previewTestCatalog(version, number) {
  // Synthetic, local-only ordering cases; no such release is published or
  // fetched. Retain the validated matrix while changing its versioned URLs.
  const value = structuredClone(catalog);
  value.version = version;
  value.tag = `v${version}-preview.${number}`;
  value.releaseUrl = `https://github.com/flyfish-dev/opsdeck/releases/tag/${value.tag}`;
  for (const item of value.packages)
    item.name = item.name.replace(/^OpsDeck_[^_]+_/, `OpsDeck_${version}_`);
  for (const item of [...value.packages, ...value.metadata]) {
    item.downloadUrl = `/downloads/${value.tag}/${item.name}`;
    item.githubUrl = `https://github.com/flyfish-dev/opsdeck/releases/download/${value.tag}/${item.name}`;
  }
  return validateCatalog(value);
}
const versionRaces = [
  ["numeric major", ["2.0.0", 1], ["10.0.0", 1]],
  ["numeric minor", ["1.9.0", 1], ["1.10.0", 1]],
  ["numeric patch", ["1.0.9", 1], ["1.0.10", 1]],
  ["numeric preview run", ["1.0.0", 2], ["1.0.0", 10]],
];
function assertReleaseDownload(value, source) {
  assert(
    document.querySelector(".version-line").textContent.includes(value.tag),
  );
  const file = value.packages.find(
    (item) =>
      item.platform === "windows" &&
      item.architecture === "x64" &&
      item.kind === "setup",
  );
  assert.equal(download().getAttribute("download"), file.name);
  assert.equal(
    download().getAttribute("href"),
    source === "edge" ? file.downloadUrl : file.githubUrl,
  );
  assert(
    document.querySelector(".download-source").textContent.includes(
      source === "edge" ? "Cloudflare 边缘下载" : "GitHub 备用下载",
    ),
  );
  for (const link of document.querySelectorAll(".metadata-links a[download]")) {
    const item = value.metadata.find(
      (entry) => entry.name === link.getAttribute("download"),
    );
    assert.equal(
      link.getAttribute("href"),
      source === "edge" ? item.downloadUrl : item.githubUrl,
    );
  }
}

test("published fallback retains its preview tag, real repository links and all six architectures", () => {
  assert.equal(catalog.channel, "preview");
  assert.match(catalog.tag, /-preview\.[1-9]\d*$/);
  assert.equal(catalog.packages.length, 24);
  assert.deepEqual(
    [
      ...new Set(
        catalog.packages.map((file) => file.platform + "/" + file.architecture),
      ),
    ].sort(),
    [
      "linux/arm64",
      "linux/x64",
      "macos/arm64",
      "macos/x64",
      "windows/arm64",
      "windows/x64",
    ],
  );
  for (const file of [...catalog.packages, ...catalog.metadata]) {
    assert.equal(
      file.githubUrl,
      `https://github.com/flyfish-dev/opsdeck/releases/download/${catalog.tag}/${file.name}`,
    );
    assert.match(file.sha256, /^[0-9a-f]{64}$/);
    assert(file.size > 0);
  }
});

test("the UI shows the complete preview tag and never silently guesses an architecture", async (t) => {
  await mount(t, "/download?platform=windows");
  assert(
    document.querySelector(".version-line").textContent.includes(catalog.tag),
  );
  assert(
    document.querySelector(".version-block").textContent.includes("预发布"),
  );
  assert.equal(download(), null);
  assert.match(
    document.querySelector(".selected-package").textContent,
    /选择 Windows 的处理器架构/,
  );
  assert.equal(
    document.querySelectorAll('.architecture-options [aria-pressed="true"]')
      .length,
    0,
  );
});

test("every OS and architecture selects its recommended package and every alternative uses the correct hash and URL", async (t) => {
  const { calls } = await mount(t, "/download");
  const names = { windows: "Windows", macos: "macOS", linux: "Linux" };
  const recommended = { windows: "setup", macos: "dmg", linux: "appimage" };
  let checked = 0;
  for (const platform of Object.keys(names))
    for (const architecture of ["x64", "arm64"]) {
      const platformButton = byText(".os-tabs button", names[platform]);
      platformButton.focus();
      await click(platformButton);
      assert.equal(download(), null);
      assert.equal(document.activeElement, platformButton);
      const label =
        platform === "macos"
          ? architecture === "x64"
            ? "Intel"
            : "Apple Silicon"
          : architecture === "x64"
            ? "x64"
            : "ARM64";
      await click(byText(".architecture-options button", label));
      assert.equal(selectedFile().kind, recommended[platform]);
      const expected = catalog.packages.filter(
        (file) =>
          file.platform === platform && file.architecture === architecture,
      );
      document.querySelector(".other-formats").open = true;
      assert.equal(
        document.querySelectorAll(".format-list > button").length,
        expected.length,
      );
      for (let index = 0; index < expected.length; index++) {
        await click(document.querySelectorAll(".format-list > button")[index]);
        const file = selectedFile();
        assert.equal(file.name, expected[index].name);
        assert(download().textContent.includes(names[platform]));
        assert(download().textContent.includes(label));
        assert.equal(download().getAttribute("href"), file.downloadUrl);
        if (platform === "windows") {
          assert(
            document.querySelector("#windows-install-help").textContent.includes(file.name),
            "troubleshooting identifies the selected file after each format change",
          );
          assert(
            document.querySelector(".verify-commands code").textContent.includes(file.name),
            "the PowerShell checksum command follows the selected package",
          );
        }
        assert.equal(
          document.querySelectorAll('.format-list [aria-pressed="true"]')
            .length,
          1,
        );
        let copied = "";
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            async writeText(value) {
              copied = value;
            },
          },
        });
        await click(byText(".file-integrity button", "复制 SHA-256"));
        assert.equal(copied, file.sha256);
        assert.equal(document.querySelector("#file-sha").value, file.sha256);
        checked++;
      }
    }
  assert.equal(checked, 24);
  assert.deepEqual(calls, [
    "/api/releases/latest?channel=preview",
    "/releases/fallback.json",
  ]);
});

test("an unavailable edge API falls back only to real GitHub assets and release metadata", async (t) => {
  const { calls } = await mount(
    t,
    "/download?platform=linux&arch=arm64",
    async (url) => {
      if (url.startsWith("/api/")) throw new Error("TEST-OFFLINE");
      return json(catalog);
    },
  );
  assert.deepEqual(calls, [
    "/api/releases/latest?channel=preview",
    "/releases/fallback.json",
  ]);
  assert.equal(download().href, selectedFile().githubUrl);
  assert.match(
    document.querySelector(".download-source").textContent,
    /GitHub 备用下载/,
  );
  assert(
    !document
      .querySelector(".download-source")
      .textContent.includes("Cloudflare 边缘下载"),
  );
  for (const link of document.querySelectorAll(".metadata-links a[download]")) {
    assert.equal(
      link.href,
      catalog.metadata.find(
        (item) => item.name === link.getAttribute("download"),
      ).githubUrl,
    );
  }
});

test("a preview request rejects a valid catalog from the stable channel and uses the verified preview fallback", async (t) => {
  const { calls } = await mount(
    t,
    "/download?platform=windows&arch=x64",
    async (url) =>
      json(url.startsWith("/api/") ? stableTestCatalog() : catalog),
  );
  assert.deepEqual(calls, [
    "/api/releases/latest?channel=preview",
    "/releases/fallback.json",
  ]);
  assert.equal(download().href, selectedFile().githubUrl);
  assert.match(
    document.querySelector(".version-line").textContent,
    /-preview\./,
  );
});

test("a verified fallback enables GitHub downloads while the edge request is pending and upgrades when it succeeds", async (t) => {
  let completeEdge;
  await mount(t, "/download?platform=macos&arch=arm64", (url) =>
    url.startsWith("/api/")
      ? new Promise((resolve) => {
          completeEdge = resolve;
        })
      : Promise.resolve(json(catalog)),
  );
  assert.equal(download().href, selectedFile().githubUrl);
  assert.match(
    document.querySelector(".source-note").textContent,
    /正在检查边缘下载/,
  );
  assert.equal(document.querySelector(".source-note button").disabled, true);
  await act(async () => {
    completeEdge(json(catalog));
    await Promise.resolve();
  });
  await flush();
  assert.equal(download().getAttribute("href"), selectedFile().downloadUrl);
  assert.match(
    document.querySelector(".download-source").textContent,
    /Cloudflare 边缘下载/,
  );
});

test("refresh retains a verified download and a late fallback cannot overwrite a successful edge response", async (t) => {
  let refreshing = false,
    completeEdge,
    completeFallback;
  await mount(t, "/download?platform=windows&arch=x64", (url) => {
    if (!refreshing)
      return Promise.resolve(
        url.startsWith("/api/")
          ? new Response("offline", { status: 503 })
          : json(catalog),
      );
    return new Promise((resolve) => {
      if (url.startsWith("/api/")) completeEdge = resolve;
      else completeFallback = resolve;
    });
  });
  const original = download().href;
  refreshing = true;
  await click(document.querySelector(".source-note button"));
  assert.equal(download().href, original);
  assert.equal(document.querySelector(".package-state"), null);
  await act(async () => {
    completeEdge(json(catalog));
    await Promise.resolve();
  });
  await flush();
  assert.equal(download().getAttribute("href"), selectedFile().downloadUrl);
  await act(async () => {
    completeFallback(json(catalog));
    await Promise.resolve();
  });
  await flush();
  assert.equal(download().getAttribute("href"), selectedFile().downloadUrl);
  assert.match(
    document.querySelector(".download-source").textContent,
    /Cloudflare 边缘下载/,
  );
});

test("an older edge response that arrives first upgrades to a newer verified fallback", async (t) => {
  for (const [label, oldVersion, newVersion] of versionRaces) {
    await t.test(label, async (subtest) => {
      const older = previewTestCatalog(...oldVersion),
        newer = previewTestCatalog(...newVersion);
      let completeFallback;
      await mount(subtest, "/download?platform=windows&arch=x64", (url) =>
        url.startsWith("/api/")
          ? Promise.resolve(json(older))
          : new Promise((resolve) => {
              completeFallback = resolve;
            }),
      );
      assertReleaseDownload(older, "edge");
      await act(async () => {
        completeFallback(json(newer));
        await Promise.resolve();
      });
      await flush();
      assertReleaseDownload(newer, "github");
      assert.equal(
        document.querySelector(".source-note button").disabled,
        false,
      );
    });
  }
});

test("a newer fallback is retained when an older edge response arrives later or both sources regress on refresh", async (t) => {
  for (const [label, oldVersion, newVersion] of versionRaces) {
    await t.test(label, async (subtest) => {
      const older = previewTestCatalog(...oldVersion),
        newer = previewTestCatalog(...newVersion);
      let completeEdge,
        refreshing = false;
      await mount(subtest, "/download?platform=windows&arch=x64", (url) => {
        if (refreshing) return Promise.resolve(json(older));
        return url.startsWith("/api/")
          ? new Promise((resolve) => {
              completeEdge = resolve;
            })
          : Promise.resolve(json(newer));
      });
      assertReleaseDownload(newer, "github");
      assert.equal(
        document.querySelector(".source-note button").disabled,
        true,
      );
      await act(async () => {
        completeEdge(json(older));
        await Promise.resolve();
      });
      await flush();
      assertReleaseDownload(newer, "github");
      refreshing = true;
      await click(document.querySelector(".source-note button"));
      assertReleaseDownload(newer, "github");
      assert.equal(
        document.querySelector(".source-note button").disabled,
        false,
      );
      assert.equal(document.querySelector(".package-state"), null);
    });
  }
});

test("a malformed fallback or unavailable catalogs expose retry and GitHub history without an unverified download", async (t) => {
  let restored = false;
  const invalid = structuredClone(catalog);
  invalid.packages[0].githubUrl = "https://untrusted.invalid/installer.exe";
  await mount(t, "/download?platform=windows&arch=x64", async (url) => {
    if (restored) return json(catalog);
    if (url.startsWith("/api/"))
      return new Response("unavailable", { status: 503 });
    return json(invalid);
  });
  assert.equal(download(), null);
  assert.match(
    document.querySelector('[role="alert"]').textContent,
    /暂时无法读取版本清单/,
  );
  assert.equal(
    byText(".download-aside a", "全部历史版本").href,
    "https://github.com/flyfish-dev/opsdeck/releases",
  );
  restored = true;
  await click(byText(".package-state button", "重新加载"));
  assert.equal(download().getAttribute("href"), selectedFile().downloadUrl);
});

test("direct hashes, same-path hash changes and history restoration find the rendered guide target", async (t) => {
  const { scrolls } = await mount(t, "/guide#tax");
  assert(scrolls.some((item) => item.id === "tax"));
  await act(async () => {
    window.location.hash = "#scope";
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  await flush();
  assert(scrolls.some((item) => item.id === "scope"));
  assert.equal(document.querySelector("h1").textContent, "使用与接入指南");
  await click(document.querySelector('header a[href="/download"]'));
  await act(async () => {
    window.history.back();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  await flush();
  assert.equal(window.location.hash, "#scope");
  assert.equal(scrolls.at(-1).id, "scope");
});

test("download selection remains aligned with the URL after routing away, back and to the same bare route", async (t) => {
  await mount(t, "/download");
  await click(byText(".os-tabs button", "macOS"));
  await click(byText(".architecture-options button", "Apple Silicon"));
  await click(document.querySelector('header a[href="/download"]'));
  assert.equal(window.location.pathname + window.location.search, "/download");
  assert.equal(download(), null);
  await click(byText(".os-tabs button", "macOS"));
  await click(byText(".architecture-options button", "Apple Silicon"));
  assert.equal(selectedFile().platform, "macos");
  assert.equal(selectedFile().architecture, "arm64");
  await click(document.querySelector('header a[href="/guide"]'));
  await act(async () => {
    window.history.back();
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
  await flush();
  assert.equal(selectedFile().platform, "macos");
  assert.equal(selectedFile().architecture, "arm64");
  await click(document.querySelector('header a[href="/download"]'));
  assert.equal(window.location.pathname + window.location.search, "/download");
  assert.equal(download(), null);
});

test("hash help navigation preserves the selected package format and full checksum", async (t) => {
  await mount(t, "/download?platform=windows&arch=x64");
  document.querySelector(".other-formats").open = true;
  await click(byText(".format-list button", "MSI 安装包"));
  const file = selectedFile();
  await click(byText(".file-integrity button", "复制 SHA-256"));
  await click(document.querySelector('.hash-panel a[href="#verify-download"]'));
  assert.equal(window.location.hash, "#verify-download");
  assert.equal(selectedFile().name, file.name);
  assert.equal(document.querySelector("#file-sha").value, file.sha256);
});

test("feature tabs support arrows, Home and End with one roving keyboard stop", async (t) => {
  await mount(t);
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  assert.equal(tabs.length, 4);
  tabs[0].focus();
  await key(tabs[0], "End");
  assert.equal(document.activeElement, tabs[3]);
  assert.equal(tabs[3].getAttribute("aria-selected"), "true");
  assert.equal(tabs.filter((tab) => tab.tabIndex === 0).length, 1);
  await key(tabs[3], "ArrowRight");
  assert.equal(document.activeElement, tabs[0]);
  await key(tabs[0], "ArrowLeft");
  assert.equal(document.activeElement, tabs[3]);
  await key(tabs[3], "Home");
  assert.equal(document.activeElement, tabs[0]);
  assert.equal(
    document.querySelector('[role="tabpanel"]').getAttribute("aria-labelledby"),
    tabs[0].id,
  );
  assert.equal(
    (await key(tabs[0], "Tab")).defaultPrevented,
    false,
    "native Tab navigation must not be trapped",
  );
});

test("copy failure leaves a labelled selectable full checksum, and a late success identifies the original file", async (t) => {
  await mount(t, "/download?platform=windows&arch=x64");
  const first = selectedFile();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      async writeText() {
        throw new Error("TEST-DENIED");
      },
    },
  });
  await click(byText(".file-integrity button", "复制 SHA-256"));
  const textarea = document.querySelector("#file-sha");
  assert.equal(textarea.value, first.sha256);
  assert(document.querySelector('label[for="file-sha"]'));
  await act(() => textarea.focus());
  assert.equal(textarea.selectionStart, 0);
  assert.equal(textarea.selectionEnd, 64);
  assert.match(document.querySelector(".toast").textContent, /无法自动复制/);
  let finish;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    },
  });
  await click(byText(".file-integrity button", "复制 SHA-256"));
  document.querySelector(".other-formats").open = true;
  await click(byText(".format-list button", "MSI 安装包"));
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  await flush();
  assert(document.querySelector(".toast").textContent.includes(first.name));
  assert.notEqual(selectedFile().name, first.name);
});

test("the product preview has an accessible name and the guide states the actual API boundaries", async (t) => {
  await mount(t);
  const dialog = document.querySelector("dialog");
  const label =
    dialog.getAttribute("aria-label") ||
    document.getElementById(dialog.getAttribute("aria-labelledby"))
      ?.textContent;
  assert(label?.includes("OpsDeck"));
  assert.match(document.querySelector(".product-image img").alt, /实际界面/);
  await click(document.querySelector('header a[href="/guide"]'));
  const scope = document.getElementById("scope").textContent,
    tax = document.getElementById("tax").textContent;
  assert.match(scope, /经营所得 A 表/);
  assert.match(scope, /真实授权、模板与生产联调/);
  assert.match(scope, /目前自动写入关闭/);
  assert.match(scope, /不自动发起扣款/);
  assert.match(tax, /桌面版和离线 HTML/);
  assert.match(tax, /本机同源版本/);
  assert(!scope.includes("所有税种一键自动申报"));
});
