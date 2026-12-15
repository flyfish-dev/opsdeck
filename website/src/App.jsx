import { useEffect, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  ClipboardCheck,
  Copy,
  Database,
  FileText,
  FolderArchive,
  HardDrive,
  Info,
  LoaderCircle,
  LockKeyhole,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faApple,
  faCloudflare,
  faGithub,
  faLinux,
  faWindows,
} from "@fortawesome/free-brands-svg-icons";
import { config } from "@fortawesome/fontawesome-svg-core";
import "@fortawesome/fontawesome-svg-core/styles.css";
import { validateCatalog } from "../worker/downloads.mjs";

config.autoAddCss = false;
const REPO = "https://github.com/flyfish-dev/opsdeck";
const DOCS = REPO + "/blob/main/docs/";
const RELEASE_CHANNEL = "preview";
const currentLocation = () =>
  window.location.pathname + window.location.search + window.location.hash;
const PLATFORMS = {
  windows: {
    name: "Windows",
    icon: faWindows,
    note: "x64 与 ARM64 · 当前未签名",
    recommended: "setup",
    architectures: { x64: "x64", arm64: "ARM64" },
  },
  macos: {
    name: "macOS",
    icon: faApple,
    note: "Intel 与 Apple Silicon · 当前未公证",
    recommended: "dmg",
    architectures: { x64: "Intel", arm64: "Apple Silicon" },
  },
  linux: {
    name: "Linux",
    icon: faLinux,
    note: "Ubuntu 24.04 构建基线",
    recommended: "appimage",
    architectures: { x64: "x64", arm64: "ARM64" },
  },
};
const FORMATS = {
  setup: {
    label: "安装程序",
    extension: ".exe",
    description: "通过安装向导安装应用。",
  },
  msi: {
    label: "MSI 安装包",
    extension: ".msi",
    description: "适合使用 MSI 安装流程的设备。",
  },
  portable: {
    label: "便携包",
    extension: "压缩包",
    description: "解压后启动；账套仍保存在当前用户数据目录。",
  },
  standalone: {
    label: "独立程序",
    extension: "可执行文件",
    description: "适合了解系统运行库要求的用户。",
  },
  msix: {
    label: "MSIX 工程包",
    extension: ".msix",
    description: "供开发和 Store 验证使用，当前不是可信侧载安装包。",
  },
  dmg: {
    label: "磁盘映像",
    extension: ".dmg",
    description: "打开后将 OpsDeck 拖入“应用程序”。",
  },
  app: {
    label: "应用压缩包",
    extension: ".app.zip",
    description: "用 macOS 系统归档工具解压，保留应用结构。",
  },
  appimage: {
    label: "AppImage",
    extension: ".AppImage",
    description: "需要兼容的 glibc、WebKitGTK 和桌面运行库。",
  },
  deb: {
    label: "Debian 安装包",
    extension: ".deb",
    description: "在 Ubuntu 24.04 上完成安装与启动检查。",
  },
  rpm: {
    label: "RPM 安装包",
    extension: ".rpm",
    description: "已检查包结构；目标 RPM 发行版安装仍需验证。",
  },
};
const WORKFLOWS = [
  {
    label: "合同与发票",
    icon: FileText,
    title: "从业务原件开始，每笔收支都有来处。",
    text: "合同履约、分笔回款、发票确认与红冲关系留在同一份账套里。资料与业务相互关联，核对时不用在几个工具之间来回找。",
    items: [
      "合同签署、履约、验收与回款",
      "发票确认、查验说明与正红关联",
      "原件保存、内容摘要与更正历史",
    ],
  },
  {
    label: "收支与账簿",
    icon: BookOpen,
    title: "把日常流水，整理成清楚的账。",
    text: "导入银行流水，核对业务分类，生成并审核凭证。借贷校验、期间锁定与追加冲销，让每一次修改都能追溯。",
    items: [
      "CSV、TSV、XLSX 导入与核对",
      "自动 / 手工分录、审核与过账",
      "月末结账、税费调整与期间重开",
    ],
  },
  {
    label: "税务与回执",
    icon: ClipboardCheck,
    title: "准备、复核、办理、核验，逐步走完。",
    text: "整理单税种底稿，核对主体、期间和表版。受支持的申报通过本机网关接入企享云；受理、申报成功、缴款和证据归档各有清楚的状态。",
    items: [
      "配置、连接、主体信息分步诊断",
      "受支持税种复核后提交与原任务查询",
      "官方回执、完税证明与银行流水关联",
    ],
  },
  {
    label: "报表与备份",
    icon: FolderArchive,
    title: "看清经营，也带得走自己的资料。",
    text: "查看利润、资产负债与现金流，把年度资料和工商年报快照集中整理。完整备份保留账套和原件；桌面版可启用独立加密云空间，迁移前先预览，再恢复。",
    items: [
      "财务报表、CSV 导出与打印",
      "普通 / 加密备份与恢复校验",
      "加密云同步、历史版本与冲突处理",
    ],
  },
];
function External({ href, children, className = "", ...props }) {
  return (
    <a
      href={href}
      className={className}
      target="_blank"
      rel="noreferrer noopener"
      {...props}
    >
      {children}
    </a>
  );
}
function Link({ to, children, className = "", ...props }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        window.history.pushState({}, "", to);
        window.dispatchEvent(new PopStateEvent("popstate"));
        if (!to.includes("#")) window.scrollTo({ top: 0, behavior: "instant" });
      }}
      {...props}
    >
      {children}
    </a>
  );
}
function PlatformIcon({ platform }) {
  return (
    <FontAwesomeIcon
      icon={PLATFORMS[platform].icon}
      className={"platform-icon " + platform}
      aria-hidden="true"
    />
  );
}
function formatSize(value) {
  return (
    new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(
      value / (1024 * 1024),
    ) + " MB"
  );
}
function date(value) {
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "Asia/Shanghai",
  }).format(new Date(value));
}
function releaseOrder(tag) {
  // The publisher emits numeric release versions and preview run numbers.
  // Unknown tag schemes must not be guessed when choosing a download version.
  const match =
    /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-preview\.([1-9]\d*)$/.exec(
      tag,
    );
  if (!match) throw new Error("catalog_version_unsupported");
  return match.slice(1).map((part) => BigInt(part));
}
function compareReleaseTags(left, right) {
  const first = releaseOrder(left),
    second = releaseOrder(right);
  for (let index = 0; index < first.length; index++) {
    if (first[index] > second[index]) return 1;
    if (first[index] < second[index]) return -1;
  }
  return 0;
}
function chooseCatalog(previous, catalog, source) {
  const comparison = previous.catalog
    ? compareReleaseTags(catalog.tag, previous.catalog.tag)
    : 1;
  if (comparison > 0 || (comparison === 0 && source === "edge"))
    return { ...previous, state: "ready", catalog, source };
  return previous;
}
async function fetchCatalog(url, signal) {
  const response = await fetch(url, {
    signal,
    headers: { Accept: "application/json" },
    credentials: "omit",
  });
  if (
    !response.ok ||
    !response.headers.get("content-type")?.includes("application/json")
  )
    throw new Error("catalog_unavailable");
  if (Number(response.headers.get("content-length")) > 4 * 1024 * 1024)
    throw new Error("catalog_too_large");
  const catalog = validateCatalog(await response.json());
  if (catalog.channel !== RELEASE_CHANNEL)
    throw new Error("catalog_channel_mismatch");
  releaseOrder(catalog.tag);
  return catalog;
}
function useRelease() {
  const [result, setResult] = useState({
    state: "loading",
    catalog: null,
    source: null,
    checking: true,
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController(),
      fallbackController = new AbortController();
    let active = true,
      edgeCatalog = null,
      edgeFinished = false,
      fallbackFinished = false;
    setResult((previous) => ({
      ...previous,
      state: previous.catalog ? "ready" : "loading",
      checking: true,
    }));
    const timer = setTimeout(() => controller.abort(), 7000),
      fallbackTimer = setTimeout(() => fallbackController.abort(), 5000);
    const finish = () => {
      if (active && edgeFinished && fallbackFinished) {
        setResult((previous) =>
          previous.catalog
            ? {
                ...previous,
                source:
                  previous.catalog.tag === edgeCatalog?.tag ? "edge" : "github",
                checking: false,
              }
            : { state: "error", catalog: null, source: null, checking: false },
        );
      }
    };
    (async () => {
      try {
        const catalog = await fetchCatalog(
          "/api/releases/latest?channel=" + RELEASE_CHANNEL,
          controller.signal,
        );
        if (active) {
          edgeCatalog = catalog;
          setResult((previous) => {
            const selected = chooseCatalog(previous, catalog, "edge");
            return {
              ...selected,
              source: selected.catalog.tag === catalog.tag ? "edge" : "github",
              checking: false,
            };
          });
        }
      } catch {
        if (active)
          setResult((previous) =>
            previous.catalog
              ? { ...previous, source: "github", checking: false }
              : previous,
          );
      } finally {
        edgeFinished = true;
        clearTimeout(timer);
        finish();
      }
    })();
    (async () => {
      try {
        const catalog = await fetchCatalog(
          "/releases/fallback.json",
          fallbackController.signal,
        );
        if (active)
          setResult((previous) => {
            const selected = chooseCatalog(previous, catalog, "github");
            return {
              ...selected,
              source:
                selected.catalog.tag === edgeCatalog?.tag
                  ? "edge"
                  : selected.source,
              checking: !edgeFinished,
            };
          });
      } catch {
        /* Only both failed sources, with no verified catalog, are fatal. */
      } finally {
        fallbackFinished = true;
        clearTimeout(fallbackTimer);
        finish();
      }
    })();
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      controller.abort();
      fallbackController.abort();
    };
  }, [attempt]);
  return { ...result, refresh: () => setAttempt((value) => value + 1) };
}
function Version({ release }) {
  if (!release.catalog)
    return (
      <span className="version-line">
        {release.state === "loading" ? "正在读取版本信息…" : "版本信息暂不可用"}
      </span>
    );
  return (
    <span className="version-line">
      {release.catalog.tag}
      <span className="dot">·</span>预发布<span className="dot">·</span>
      {date(release.catalog.publishedAt)}
    </span>
  );
}
function Header({ path }) {
  return (
    <header className="header container">
      <Link to="/" className="brand" aria-label="OpsDeck 首页">
        <img src="/brand/opsdeck.png" alt="" width="36" height="36" />
        <span>OpsDeck</span>
        <span className="brand-divider" />
        <span className="brand-sub">个体管家</span>
      </Link>
      <nav aria-label="主导航">
        <Link to="/#product" aria-current={path === "/" ? "page" : undefined}>
          产品
        </Link>
        <Link
          to="/download"
          aria-current={path === "/download" ? "page" : undefined}
        >
          下载
        </Link>
        <Link to="/guide" aria-current={path === "/guide" ? "page" : undefined}>
          接入指南
        </Link>
        <a href="/demo/">在线演示</a>
        <a href="/manual/">图文手册</a>
        <External href={REPO} className="github-nav">
          <FontAwesomeIcon icon={faGithub} aria-hidden="true" />
          <span>GitHub</span>
          <ArrowUpRight size={13} />
        </External>
      </nav>
    </header>
  );
}
function ProductImage() {
  const dialog = useRef(null);
  return (
    <>
      <button
        className="product-image"
        onClick={() => dialog.current?.showModal()}
        aria-label="放大查看 OpsDeck 实际应用界面"
      >
        <img
          src="/product/workspace.png"
          width="1008"
          height="704"
          alt="OpsDeck 0.11.1 桌面版空白账套实际界面：经营总览、合同、发票、流水与账簿导航"
          fetchPriority="high"
        />
        <span className="image-caption">
          <span>桌面版实际界面 · 空白账套</span>
          <span>
            点击放大 <ArrowUpRight size={13} />
          </span>
        </span>
      </button>
      <dialog
        ref={dialog}
        className="image-dialog"
        aria-label="OpsDeck 桌面版实际界面预览"
        onClick={(event) => {
          if (event.target === dialog.current) dialog.current.close();
        }}
      >
        <div className="dialog-heading">
          <span>OpsDeck · 桌面版实际界面</span>
          <button
            aria-label="关闭预览"
            className="icon-button"
            onClick={() => dialog.current.close()}
          >
            <X size={21} />
          </button>
        </div>
        <img
          src="/product/workspace.png"
          width="1008"
          height="704"
          alt="OpsDeck 应用界面完整预览"
        />
      </dialog>
    </>
  );
}
function PlatformStrip({ release }) {
  return (
    <section
      className="platform-strip container"
      aria-labelledby="quick-download-heading"
    >
      <div className="platform-strip-intro">
        <h2 id="quick-download-heading">下载 OpsDeck</h2>
        <p>
          选择系统与架构，开始整理经营。
          <br />
          Windows、macOS 与 Linux 均有对应版本。
        </p>
        <Version release={release} />
      </div>
      {Object.entries(PLATFORMS).map(([key, value]) => (
        <div className="platform-tile" key={key}>
          <h3>
            <PlatformIcon platform={key} />
            {value.name}
          </h3>
          <p>{value.note}</p>
          <div className="architecture-links">
            {Object.entries(value.architectures).map(([arch, name]) => (
              <Link
                key={arch}
                to={"/download?platform=" + key + "&arch=" + arch}
                aria-label={"选择 " + value.name + " " + name + " 版本"}
              >
                {name}
                <ArrowDownToLine size={13} />
              </Link>
            ))}
          </div>
        </div>
      ))}
    </section>
  );
}
function ProductSection() {
  const [selected, setSelected] = useState(0);
  const current = WORKFLOWS[selected];
  return (
    <section id="product" className="product-section container">
      <div className="section-intro">
        <h2>
          为个体经营与小团队，
          <br />
          把财务工作做扎实。
        </h2>
        <p>
          从原始业务到凭证与报表，从申报准备到真实回执。
          <br className="desktop-break" />
          围绕同一份账套协作，让资料、账目和办理状态对得上。
        </p>
      </div>
      <div className="feature-tabs" role="tablist" aria-label="产品功能">
        {WORKFLOWS.map((item, index) => (
          <button
            key={item.label}
            role="tab"
            id={"feature-tab-" + index}
            aria-controls={"feature-panel-" + index}
            aria-selected={selected === index}
            tabIndex={selected === index ? 0 : -1}
            onClick={() => setSelected(index)}
            onKeyDown={(event) => {
              if (
                !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
              )
                return;
              event.preventDefault();
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? WORKFLOWS.length - 1
                    : (index +
                        (event.key === "ArrowRight" ? 1 : -1) +
                        WORKFLOWS.length) %
                      WORKFLOWS.length;
              setSelected(next);
              document.getElementById("feature-tab-" + next)?.focus();
            }}
          >
            <item.icon size={19} />
            {item.label}
          </button>
        ))}
      </div>
      <div
        className="feature-panel"
        role="tabpanel"
        id={"feature-panel-" + selected}
        aria-labelledby={"feature-tab-" + selected}
      >
        <div>
          <span className="eyebrow">有据可查，有序办理</span>
          <h3>{current.title}</h3>
          <p>{current.text}</p>
          <Link to="/guide" className="text-link">
            了解使用流程 <ArrowRight size={16} />
          </Link>
        </div>
        <ul>
          {current.items.map((item) => (
            <li key={item}>
              <CheckCheck size={19} />
              <span>{item}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="principles">
        <div>
          <HardDrive size={20} />
          <div>
            <h3>本地保存，自主备份</h3>
            <p>可选加密云同步，恢复密钥由你掌握。</p>
          </div>
        </div>
        <div>
          <ShieldCheck size={20} />
          <div>
            <h3>每一步可以核对</h3>
            <p>业务引用、回执与修改记录各有出处。</p>
          </div>
        </div>
        <div>
          <FontAwesomeIcon icon={faGithub} />
          <div>
            <h3>源码公开</h3>
            <p>查看代码、版本记录与实际构建结果。</p>
          </div>
        </div>
      </div>
    </section>
  );
}
function TaxCallout() {
  return (
    <section className="tax-callout container">
      <div>
        <span className="eyebrow">报税 API 接入</span>
        <h2>先把账理清，再把流程走完整。</h2>
        <p>
          通过本机网关配置企享云，依次检查应用、连接与主体信息。受支持税种经复核后提交；未覆盖事项保留官方办理和回执归档流程。
        </p>
        <p className="muted small">
          服务商尚需自行开通与授权。当前桌面版不连接报税网关，API
          请使用本机同源版本。
        </p>
      </div>
      <Link to="/guide#tax" className="button secondary">
        查看接入步骤 <ArrowRight size={17} />
      </Link>
    </section>
  );
}
function Home({ release }) {
  return (
    <main id="main">
      <section className="hero container">
        <div className="hero-copy">
          <div className="hero-kicker">
            <span className="pill">本地经营工作台</span>
            <span>面向个体工商户与小团队</span>
          </div>
          <h1>账务有序，经营有底。</h1>
          <p className="hero-description">
            把记账、发票、合同与报税流程，
            <br className="hero-break" />
            放进同一个工作台。
          </p>
          <div className="hero-actions">
            <Link to="/download" className="button primary">
              <ArrowDownToLine size={21} />
              下载 OpsDeck
            </Link>
            <a href="/demo/" className="button secondary">
              试用演示账套 <ChevronRight size={19} />
            </a>
          </div>
          <p className="hero-demo-note">用虚构资料练习完整流程，操作保存在当前浏览器。</p>
          <Version release={release} />
        </div>
        <div className="hero-visual">
          <ProductImage />
        </div>
      </section>
      <PlatformStrip release={release} />
      <ProductSection />
      <TaxCallout />
      <Faq />
    </main>
  );
}
function Faq() {
  return (
    <section className="faq container">
      <div>
        <span className="eyebrow">使用前，你可能想知道</span>
        <h2>常见问题</h2>
      </div>
      <div className="faq-items">
        <details>
          <summary>
            账务资料会上传到云端吗？
            <ChevronDown size={18} />
          </summary>
          <p>
            日常账套和附件默认保存在本机。桌面版 0.13.0 起，可使用单独的邀请码启用独立云空间；资料在本机加密后自动上传，云服务不保存解密密钥。不同客户各用各的空间，恢复密钥需要自行保管。报税网关按授权向服务商发送本次业务所需资料；在线演示使用虚构账套，不启用云同步或报税服务。
          </p>
        </details>
        <details>
          <summary>
            下载后就能一键报税吗？
            <ChevronDown size={18} />
          </summary>
          <p>
            需要另外开通服务商产品及主体授权，配置本机同源网关，核对当前税种与表版。当前桌面窗口不连接报税网关；真实提交默认关闭，必须先完成适用性检查和复核。
            <Link to="/guide#tax">查看接入步骤</Link>。
          </p>
        </details>
        <details>
          <summary>
            只有完税证明，没有申报回执怎么办？
            <ChevronDown size={18} />
          </summary>
          <p>
            在税务底稿中打开“官方证明与实际缴款”，选择“只有完税 / 缴款证明，先保存”。按原件填写证明类型、号码、实际金额并上传材料；原件没有独立编号时可以说明后保存。后来取得申报表或查询结果，再单独补充。完税证明号码与申报编号分别记录。
            <a href="/manual/">查看图文操作步骤</a>。
          </p>
        </details>
        <details>
          <summary>
            预缴金额比测算多几分钱，能保存吗？
            <ChevronDown size={18} />
          </summary>
          <p>
            可以按真实凭证保存。软件分别保留原测算、官方应缴、实际缴款和核实的税款本金，差额精确到分；本金暂未核清时可以留空，之后补充材料。多缴参考额保留供核对退抵税，不会自动改金额或发起退款。经营账户普通存款结息另有“银行存款利息收入”类型。
          </p>
        </details>
        <details>
          <summary>
            为什么当前提供预发布版本？
            <ChevronDown size={18} />
          </summary>
          <p>
            当前完成了六种平台与架构的构建验证，但 Windows 可信签名和 macOS
            Developer ID
            公证尚未就绪。下载页会明确列出分发状态；预发布不等同于已认证的稳定版本。
          </p>
        </details>
        <details>
          <summary>
            如何升级或更换设备？
            <ChevronDown size={18} />
          </summary>
          <p>
            桌面版 0.12.0 起可在应用内检查官网新版，后台下载并校验，确认安装前自动创建本机恢复点。启用云同步后，换机可用恢复密钥预览并恢复历史版本。迁移前仍应保存含原件的完整备份，核对最新同步状态；报税网关任务库需要另外备份。
          </p>
        </details>
      </div>
    </section>
  );
}
function architectureFromUrl() {
  const value = new URLSearchParams(window.location.search).get("arch");
  return ["x64", "arm64"].includes(value) ? value : "";
}
function platformFromUrl() {
  const value = new URLSearchParams(window.location.search).get("platform");
  if (Object.hasOwn(PLATFORMS, value)) return value;
  if (
    /Macintosh|Mac OS X/i.test(navigator.userAgent) &&
    !/iPhone|iPad/i.test(navigator.userAgent)
  )
    return "macos";
  if (
    /Linux/i.test(navigator.userAgent) &&
    !/Android/i.test(navigator.userAgent)
  )
    return "linux";
  return "windows";
}
function DownloadPage({ release, notify, route }) {
  const [platform, setPlatform] = useState(platformFromUrl);
  const [architecture, setArchitecture] = useState(architectureFromUrl);
  const [kind, setKind] = useState("");
  const [showHash, setShowHash] = useState(false);
  const settings = PLATFORMS[platform];
  useEffect(() => {
    setPlatform(platformFromUrl());
    setArchitecture(architectureFromUrl());
    setKind("");
    setShowHash(false);
  }, [route]);
  const files =
    release.catalog?.packages.filter(
      (file) =>
        file.platform === platform && file.architecture === architecture,
    ) || [];
  const chosen =
    files.find((file) => file.kind === kind) ||
    files.find((file) => file.kind === settings.recommended) ||
    files[0];
  const distribution = release.catalog?.builds.find(
    (build) =>
      build.platform === platform && build.architecture === architecture,
  )?.distribution;
  function select(nextPlatform, nextArchitecture) {
    setPlatform(nextPlatform);
    setArchitecture(nextArchitecture);
    setKind("");
    setShowHash(false);
    const query = new URLSearchParams({ platform: nextPlatform });
    if (nextArchitecture) query.set("arch", nextArchitecture);
    window.history.replaceState({}, "", "/download?" + query.toString());
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
  async function copyHash() {
    const file = chosen;
    setShowHash(true);
    try {
      await navigator.clipboard.writeText(file.sha256);
      notify(file.name + " 的 SHA-256 已复制");
    } catch {
      notify(
        "无法自动复制 " +
          file.name +
          " 的校验值，请选择该安装包后从下方完整校验值复制。",
      );
    }
  }
  return (
    <main id="main" className="download-page container">
      <div className="page-heading">
        <div>
          <span className="eyebrow">把经营工作，放回自己的桌面。</span>
          <h1>下载 OpsDeck</h1>
          <p>为你的电脑选择对应版本。升级前，请先保存完整备份。</p>
        </div>
        <div className="version-block">
          <span className="pill">预发布</span>
          <Version release={release} />
          {release.catalog && (
            <External href={release.catalog.releaseUrl}>
              版本说明 <ArrowUpRight size={13} />
            </External>
          )}
        </div>
      </div>
      <div className="download-layout">
        <section className="download-main" aria-label="选择安装包">
          <div className="os-tabs" role="group" aria-label="目标操作系统">
            {Object.entries(PLATFORMS).map(([key, item]) => (
              <button
                key={key}
                aria-pressed={platform === key}
                onClick={() => select(key, "")}
              >
                <PlatformIcon platform={key} />
                {item.name}
              </button>
            ))}
          </div>
          <div className="download-options">
            <div className="option-label">
              <span>选择处理器架构</span>
              <a href="#architecture-help" className="help-link">
                <CircleHelp size={14} />
                如何判断？
              </a>
            </div>
            <div
              className="architecture-options"
              role="group"
              aria-label={settings.name + " 处理器架构"}
            >
              {Object.entries(settings.architectures).map(([key, label]) => (
                <button
                  key={key}
                  aria-pressed={architecture === key}
                  onClick={() => select(platform, key)}
                >
                  {label}
                  {architecture === key && <Check size={15} />}
                </button>
              ))}
            </div>
          </div>
          <div className="selected-package">
            {release.state === "loading" ? (
              <div className="package-state" role="status">
                <LoaderCircle className="spin" size={23} />
                <div>
                  <h2>正在读取可用版本</h2>
                  <p>版本、文件大小与校验值将一同显示。</p>
                </div>
              </div>
            ) : release.state === "error" ? (
              <div className="package-state" role="alert">
                <Info size={23} />
                <div>
                  <h2>暂时无法读取版本清单</h2>
                  <p>可以重新加载，或直接打开 GitHub 版本页。</p>
                  <button className="text-link" onClick={release.refresh}>
                    <RefreshCw size={14} />
                    重新加载
                  </button>
                </div>
              </div>
            ) : !architecture ? (
              <div className="package-state">
                <PlatformIcon platform={platform} />
                <div>
                  <h2>选择 {settings.name} 的处理器架构</h2>
                  <p>浏览器无法可靠判断芯片，请按目标电脑选择。</p>
                </div>
              </div>
            ) : chosen ? (
              <>
                <div className="package-title">
                  <PlatformIcon platform={platform} />
                  <div>
                    <h2>OpsDeck for {settings.name}</h2>
                    <p>
                      {settings.architectures[architecture]}
                      <span className="dot">·</span>
                      {FORMATS[chosen.kind].label}
                      <span className="dot">·</span>
                      {formatSize(chosen.size)}
                    </p>
                  </div>
                  <span className="package-format">
                    {FORMATS[chosen.kind].extension}
                  </span>
                </div>
                <p className="package-description">
                  {FORMATS[chosen.kind].description}
                </p>
                <a
                  className="button primary download-button"
                  href={
                    release.source === "edge"
                      ? chosen.downloadUrl
                      : chosen.githubUrl
                  }
                  download={chosen.name}
                >
                  <ArrowDownToLine size={19} />
                  下载 {settings.name} {settings.architectures[architecture]}
                </a>
                <div className="download-source">
                  {release.source === "edge" ? (
                    <>
                      <FontAwesomeIcon icon={faCloudflare} />
                      Cloudflare 边缘下载
                    </>
                  ) : (
                    <>
                      <FontAwesomeIcon icon={faGithub} />
                      GitHub 备用下载
                    </>
                  )}
                  <span className="dot">·</span>
                  <External href={chosen.githubUrl}>
                    GitHub 原始文件 <ArrowUpRight size={12} />
                  </External>
                </div>
                {release.source === "github" && (
                  <p className="source-note">
                    {release.checking
                      ? "正在检查边缘下载；当前可直接从 GitHub 下载已验证版本。"
                      : "当前展示已验证的公开版本，使用 GitHub 备用下载。"}
                    <button
                      onClick={release.refresh}
                      disabled={release.checking}
                    >
                      {release.checking ? "检查中…" : "重新检查"}
                    </button>
                  </p>
                )}
                <div className="file-integrity">
                  <span title={chosen.name}>{chosen.name}</span>
                  <button onClick={copyHash}>
                    <Copy size={14} />
                    复制 SHA-256
                  </button>
                </div>
                {showHash && (
                  <div className="hash-panel">
                    <label htmlFor="file-sha">此安装包的完整 SHA-256</label>
                    <textarea
                      id="file-sha"
                      value={chosen.sha256}
                      readOnly
                      rows={2}
                      onFocus={(event) => event.target.select()}
                    />
                    <a href="#verify-download">
                      如何校验下载文件 <ArrowRight size={13} />
                    </a>
                  </div>
                )}
              </>
            ) : (
              <p role="alert">
                这个版本未提供所选安装包。请使用 GitHub 完整版本页核对。
              </p>
            )}
          </div>
          {chosen && (
            <details className="other-formats">
              <summary>
                其他安装格式{" "}
                <span>
                  {files.length} 种格式 <ChevronDown size={15} />
                </span>
              </summary>
              <div className="format-list">
                {files.map((file) => (
                  <button
                    key={file.name}
                    aria-pressed={chosen.name === file.name}
                    className={chosen.name === file.name ? "active" : ""}
                    onClick={() => {
                      setKind(file.kind);
                      setShowHash(false);
                    }}
                  >
                    <div>
                      <strong>{FORMATS[file.kind].label}</strong>
                      <span>{FORMATS[file.kind].description}</span>
                    </div>
                    <span>
                      {formatSize(file.size)}
                      {chosen.name === file.name ? (
                        <Check size={16} />
                      ) : (
                        <ChevronRight size={16} />
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </details>
          )}
        </section>
        <aside className="download-aside">
          <div>
            <ShieldCheck size={23} />
            <h2>安装之前，了解当前版本。</h2>
            <p>这是预发布版本。下载文件与 GitHub Release 使用相同的校验值。</p>
          </div>
          <div className="distribution-note">
            <h3>{settings.name} 分发状态</h3>
            {platform === "windows" ? (
              <p>
                当前 Windows 包未签名，MSIX
                仅供工程验证。系统可能无法确认发布者；如你的设备要求可信签名，请等待后续签名版本。
              </p>
            ) : platform === "macos" ? (
              <p>
                当前应用采用 ad-hoc 签名，尚未完成 Apple 公证。如设备要求
                Developer ID / Gatekeeper 认证，请等待后续公证版本。
              </p>
            ) : (
              <p>
                在 Ubuntu 24.04 上构建，要求 glibc 2.39
                或更高；便携包仍需要图形运行库。RPM 目标发行版安装尚未完成验证。
              </p>
            )}
            {distribution && (
              <p className="small muted">
                清单状态：
                {distribution.ready
                  ? "满足本批次分发门禁"
                  : "仍有正式分发条件待完成"}
              </p>
            )}
            {platform === "windows" && (
              <a className="text-link" href="#windows-install-help">
                Windows 安装与打不开排查 <ArrowRight size={14} />
              </a>
            )}
          </div>
          <External href={DOCS + "RELEASE_HANDOFF.md"} className="text-link">
            查看完整交接与验证范围 <ArrowUpRight size={15} />
          </External>
          <External href={REPO + "/releases"} className="text-link">
            全部历史版本 <ArrowUpRight size={15} />
          </External>
        </aside>
      </div>
      <section id="architecture-help" className="download-help">
        <h2>选择适合你的架构</h2>
        <div className="help-grid">
          <article>
            <h3>
              <PlatformIcon platform="windows" />
              Windows
            </h3>
            <p>
              打开“设置 → 系统 → 关于”，查看系统类型。64 位操作系统、基于
              x64 的处理器选 x64；基于 ARM 的处理器选 ARM64。当前没有
              32 位 Windows 版本，处理器为 x64 不代表操作系统也是 64 位。
            </p>
          </article>
          <article>
            <h3>
              <PlatformIcon platform="macos" />
              macOS
            </h3>
            <p>
              打开 Apple 菜单中的“关于本机”。芯片为 Apple M 系列时选 Apple
              Silicon；处理器为 Intel 时选 Intel。
            </p>
          </article>
          <article>
            <h3>
              <PlatformIcon platform="linux" />
              Linux
            </h3>
            <p>
              在终端运行 <code>uname -m</code>。<code>x86_64</code> 对应 x64；
              <code>aarch64</code> 对应 ARM64。还需核对发行版和运行库。
            </p>
          </article>
        </div>
      </section>
      {platform === "windows" && (
        <section id="windows-install-help" className="faq windows-install-help">
          <div>
            <span className="eyebrow">Windows 安装帮助</span>
            <h2>按看到的提示排查。</h2>
            <p className="small muted">
              首次安装建议选择“安装程序”。独立程序和便携包仍需要本机运行环境。
            </p>
          </div>
          <div className="faq-items">
            <details>
              <summary>
                “此应用无法在你的电脑上运行”
                <ChevronDown size={18} />
              </summary>
              <div className="troubleshooting-steps">
                <ol>
                  <li>
                    核对“系统类型”中的操作系统位数和处理器架构。x64 包需要
                    64 位 Windows 和 x64 处理器；ARM64 包用于 ARM 设备。
                  </li>
                  <li>
                    使用本页带有版本、系统和架构的完整文件名。旧 continuous
                    发布中的通用文件名不能用来判断架构。
                  </li>
                  <li>
                    等待下载完成，再核对文件大小与 SHA-256。若不同，请通过本页或
                    GitHub 原始文件重新下载。
                  </li>
                </ol>
                {chosen && (
                  <p className="expected-download">
                    当前所选文件：<code>{chosen.name}</code>
                    <br />
                    完整大小：{chosen.size.toLocaleString("zh-CN")} 字节。
                    <a href="#verify-download">查看校验方法</a>
                  </p>
                )}
                <p>
                  仍然失败时，请保留完整文件名、校验值、Windows
                  版本、系统类型和报错截图，便于定位具体安装包。
                </p>
                <External href="https://support.microsoft.com/en-gb/windows/experience/compatibility/32-bit-and-64-bit-windows-frequently-asked-questions">
                  微软：查看 Windows 位数与系统类型 <ArrowUpRight size={12} />
                </External>
              </div>
            </details>
            <details>
              <summary>
                提示缺少 WebView2，或没有打开应用窗口
                <ChevronDown size={18} />
              </summary>
              <p>
                先核对文件架构和完整性，再使用安装程序完成安装。若系统明确提示缺少
                WebView2，请从微软官网下载与设备匹配的 Evergreen Runtime；只有
                Edge 浏览器不等于已装好 WebView2 Runtime。
                <External href="https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download-section">
                  微软 WebView2 下载
                </External>。
                已安装仍打不开时，请保留启动错误信息，不要删除账套数据。
              </p>
            </details>
            <details>
              <summary>
                提示无法验证发布者，或被设备策略阻止
                <ChevronDown size={18} />
              </summary>
              <p>
                当前 Windows 预发布包尚未签名。若设备要求可信签名，请联系设备管理员或
                等待签名版本；不需要关闭系统安全保护，也不要安装开发者根证书。
                文件校验值只能确认下载内容，不能替代可信发布者签名。
              </p>
            </details>
          </div>
        </section>
      )}
      <section id="verify-download" className="verify-section">
        <div>
          <span className="eyebrow">下载之后</span>
          <h2>用校验值确认文件完整。</h2>
          <p>
            计算下载文件的
            SHA-256，与这里的完整值逐字符比较。校验值和构建溯源用于确认来源与内容，不能替代系统签名。
          </p>
        </div>
        <div className="verify-commands">
          <label>Windows PowerShell</label>
          <code>
            {platform === "windows" && chosen
              ? `Get-FileHash -LiteralPath ".\\${chosen.name}" -Algorithm SHA256`
              : "Get-FileHash -LiteralPath \".\\你的安装包\" -Algorithm SHA256"}
          </code>
          <label>macOS</label>
          <code>shasum -a 256 你的安装包</code>
          <label>Linux</label>
          <code>sha256sum 你的安装包</code>
        </div>
      </section>
      {release.catalog && (
        <div className="metadata-links">
          <strong>发布资料</strong>
          {release.catalog.metadata.map((item) => (
            <a
              key={item.name}
              href={
                release.source === "edge" ? item.downloadUrl : item.githubUrl
              }
              download={item.name}
            >
              {item.name}
              <ArrowDownToLine size={13} />
            </a>
          ))}
          <External href={release.catalog.buildUrl}>
            构建记录
            <ArrowUpRight size={13} />
          </External>
        </div>
      )}
      <TaxCallout />
    </main>
  );
}
function Guide() {
  return (
    <main id="main" className="guide-page container">
      <div className="page-heading">
        <div>
          <span className="eyebrow">从第一次使用，到完整办理。</span>
          <h1>使用与接入指南</h1>
          <p>先建立自己的账套，再按需要启用报税服务。</p>
        </div>
        <Link to="/download" className="button secondary">
          下载应用 <ArrowDownToLine size={17} />
        </Link>
      </div>
      <div className="guide-layout">
        <aside className="guide-nav" aria-label="指南目录">
          <a href="#start">开始使用</a>
          <a href="#workflow">日常业务流程</a>
          <a href="#tax">接入报税 API</a>
          <a href="#scope">当前支持范围</a>
          <a href="#backup">升级与备份</a>
          <a href="/manual/">完整图文手册</a>
        </aside>
        <div className="guide-content">
          <section id="start">
            <span className="step-label">01 / 开始使用</span>
            <h2>建立一份属于你的账套。</h2>
            <p>
              按操作系统与处理器下载应用。首次使用先填写主体资料、征收方式、纳税周期与启用期间；也可使用独立演示账套了解界面。
            </p>
            <div className="guide-note">
              <Database size={20} />
              <p>演示账套与真实账套分开保存。演示数据不能通过报税 API 提交。可以先<a href="/demo/">打开在线演示</a>，用虚构资料练习。</p>
            </div>
            <p>
              <a href="/manual/">打开完整图文操作手册</a>，按实际截图练习合同、发票、收付款、凭证、结账与备份流程。
            </p>
          </section>
          <section id="workflow">
            <span className="step-label">02 / 日常业务</span>
            <h2>让原件、流水、账簿与回执对应起来。</h2>
            <ol className="workflow-steps">
              <li>
                <strong>整理合同与发票</strong>
                <span>录入业务资料，关联原件与实际履约、收付款。</span>
              </li>
              <li>
                <strong>核对收支流水</strong>
                <span>导入银行记录，核对分类、金额、日期与业务引用。</span>
              </li>
              <li>
                <strong>审核凭证与账簿</strong>
                <span>完成借贷检查、审核过账和期末调整，处理未核对事项。</span>
              </li>
              <li>
                <strong>准备并复核税务底稿</strong>
                <span>
                  按税种、主体、期间与适用政策核对，完成后再办理申报。
                </span>
              </li>
              <li>
                <strong>保存真实结果并归档</strong>
                <span>
                  申报、缴款、银行记账分别核实，保存回执与原件，再完成结账。
                </span>
              </li>
            </ol>
          </section>
          <section id="tax">
            <span className="step-label">03 / 报税 API</span>
            <h2>开通服务，配置网关，分步检查。</h2>
            <p>
              当前报税 API 由本机同源网关连接企享云。桌面版和离线 HTML
              负责本地经营管理；API 请使用从源码启动的本机同源版本。
            </p>
            <ol className="setup-steps">
              <li>
                <strong>在企享云开通应用与产品</strong>
                <p>
                  确认实际开通的税种、地区、主体及办税授权。应用认证成功不代表所有产品或主体均已授权。
                </p>
                <External href="https://s.apifox.cn/apidoc/docs-site/2393904/doc-2162821">
                  服务商官方接入文档 <ArrowUpRight size={13} />
                </External>
              </li>
              <li>
                <strong>配置本机服务端</strong>
                <p>
                  按仓库接入指南准备 Node.js 24+，将示例配置复制为本机{" "}
                  <code>.env</code>
                  ，填写应用、主体及产品标识。真实提交开关先保持关闭，修改配置后重启网关。
                </p>
                <External href={DOCS + "ONE_CLICK_TAX_SETUP.md"}>
                  查看逐项配置与启动命令 <ArrowUpRight size={13} />
                </External>
              </li>
              <li>
                <strong>运行三个只读诊断</strong>
                <p>
                  依次检查配置完整性、应用连接和主体信息。未开通、权限不足、IP
                  白名单、签名或表版问题会给出可处理的原因；诊断不会发起申报或扣款。
                </p>
              </li>
              <li>
                <strong>核对模板与业务适用性</strong>
                <p>
                  核对经营者、所属期、预缴基线、扣除选项和当期表版。当前尚未获得可确认兼容的增值税写入协议，自动提交保持关闭；可查询企业资料与表版，并在官方系统办理后归档。
                </p>
              </li>
              <li>
                <strong>完成联调，再复核正式提交</strong>
                <p>
                  取得真实主体授权和受支持税种联调结果后，再由有权人员启用提交。出现超时或未知结果时查询原任务，不能盲目重复申报。
                </p>
              </li>
              <li>
                <strong>核验回执、缴款与原件</strong>
                <p>
                  对照官方结果保存申报证据。支持的已缴经营所得 A
                  表可主动获取服务商完税证明；实际资金变动仍按银行日期和流水核对。
                </p>
              </li>
            </ol>
            <div className="guide-note">
              <LockKeyhole size={20} />
              <p>
                应用密钥、令牌与真实纳税人模板保留在本机服务端。不要把密钥填进公开官网、聊天或
                GitHub 仓库。
              </p>
            </div>
          </section>
          <section id="scope">
            <span className="step-label">04 / 支持范围</span>
            <h2>让自动办理与人工办理各有去处。</h2>
            <div className="scope-list">
              <article>
                <span className="scope-badge">已接代码流程</span>
                <h3>经营所得 A 表</h3>
                <p>
                  单一经营者、查账据实的预缴流程。支持准备、复核、提交、逐投资者反馈查询，以及符合条件时的完税证明获取。仍需真实授权、模板与生产联调。
                </p>
              </article>
              <article>
                <span className="scope-badge subdued">只读检查与官方办理</span>
                <h3>增值税及附加</h3>
                <p>
                  支持企业资料、表版、清册及历史任务查询。目前自动写入关闭：公开协议尚不足以确认旧表兼容性，不能把未知返回值猜成可提交。申报使用官方系统完成，再保留真实回执与账务关联。
                </p>
              </article>
              <article>
                <span className="scope-badge subdued">官方办理衔接</span>
                <h3>其他税种与后续事项</h3>
                <p>
                  经营所得 B/C
                  表、印花税和其他事项通过官方渠道办理。缴款、更正、税局作废与退款保留真实证据及账务衔接，不自动发起扣款。
                </p>
              </article>
            </div>
            <External
              href={DOCS + "TAX_WORKFLOW_MATRIX.md"}
              className="text-link"
            >
              查看完整税务流程矩阵 <ArrowUpRight size={15} />
            </External>
            <p className="small muted">
              代码与协议测试不等同于真实生产申报验收。具体能力以所用版本的接入指南和实际服务商权限为准。
            </p>
          </section>
          <section id="backup">
            <span className="step-label">05 / 升级与迁移</span>
            <h2>先保存原件，再迁移账套。</h2>
            <p>
              升级或更换设备前导出包含原件的完整备份。应用继续使用 v9
              备份格式；恢复后核对主体、期间、附件与税务事实。浏览器账套与报税网关任务库分别保存，使用
              API 时两者都需要备份。
            </p>
            <p>
              固定使用同一浏览器、地址与端口。恢复历史备份不会改变税局已经发生的申报和缴款，应核对备份时间之后的外部事实。
            </p>
            <p>
              桌面版在“应用与更新”中检查官网版本；下载通过完整性校验后，由你确认安装。在“云端同步与恢复”中，使用个人或客户独立的邀请码开通空间，保存恢复密钥后启用自动同步。断网时继续本机工作，重连后重试；“已同步”表示本次版本已取得云端确认。多设备修改产生冲突时，先预览两边内容再选择保留方式。
            </p>
            <External href={DOCS + "RELEASE_HANDOFF.md"} className="text-link">
              版本交接、升级与验收说明 <ArrowUpRight size={15} />
            </External>
          </section>
        </div>
      </div>
    </main>
  );
}
function Footer() {
  return (
    <footer className="footer container">
      <div className="footer-brand">
        <img src="/brand/opsdeck.png" width="25" height="25" alt="" />
        <strong>OpsDeck</strong>
        <span>让每一笔经营，有据可循。</span>
      </div>
      <div>
        <a href="/manual/">图文手册</a>
        <Link to="/guide">接入指南</Link>
        <a href="/demo/">在线演示</a>
        <External href={REPO + "/issues"}>问题反馈</External>
        <External href={REPO}>源码</External>
        <a href="/THIRD_PARTY_NOTICES.txt">图标与许可</a>
      </div>
      <p>
        © 2026 OpsDeck<span>账务数据保存在你的设备上。</span>
      </p>
    </footer>
  );
}
export function App() {
  const [location, setLocation] = useState(currentLocation);
  const [toast, setToast] = useState("");
  const release = useRelease();
  const route = location.split("#")[0],
    path = route.split("?")[0].replace(/\/$/, "") || "/";
  useEffect(() => {
    const change = () => setLocation(currentLocation());
    window.addEventListener("popstate", change);
    window.addEventListener("hashchange", change);
    return () => {
      window.removeEventListener("popstate", change);
      window.removeEventListener("hashchange", change);
    };
  }, []);
  useEffect(() => {
    if (!window.location.hash) return;
    const frame = requestAnimationFrame(() => {
      let id;
      try {
        id = decodeURIComponent(window.location.hash.slice(1));
      } catch {
        return;
      }
      const target = document.getElementById(id);
      if (!target) return;
      if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ behavior: "auto" });
    });
    return () => cancelAnimationFrame(frame);
  }, [location]);
  useEffect(() => {
    document.title =
      path === "/download"
        ? "下载 OpsDeck · Windows、macOS 与 Linux"
        : path === "/guide"
          ? "使用与报税 API 接入指南 · OpsDeck"
          : "OpsDeck 个体管家 · 账务有序，经营有底";
    document
      .querySelector('link[rel="canonical"]')
      ?.setAttribute(
        "href",
        "https://opsdeck.flyfish.group" + (path === "/" ? "/" : path),
      );
  }, [path]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 4200);
    return () => clearTimeout(timer);
  }, [toast]);
  return (
    <>
      <a href="#main" className="skip-link">
        跳到主要内容
      </a>
      <Header path={path} />
      {path === "/" ? (
        <Home release={release} />
      ) : path === "/download" ? (
        <DownloadPage route={route} release={release} notify={setToast} />
      ) : path === "/guide" ? (
        <Guide />
      ) : (
        <main id="main" className="not-found container">
          <span className="eyebrow">404</span>
          <h1>这个页面不存在。</h1>
          <p>你可以回到首页，或查看当前可下载版本。</p>
          <Link to="/" className="button primary">
            返回首页 <ArrowRight size={17} />
          </Link>
        </main>
      )}
      <Footer />
      <div
        className={"toast " + (toast ? "visible" : "")}
        role="status"
        aria-live="polite"
      >
        {toast && (
          <>
            <Check size={17} />
            {toast}
          </>
        )}
      </div>
    </>
  );
}
