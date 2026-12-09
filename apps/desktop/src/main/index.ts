// Use require() directly — Electron's module interceptor matches the literal "electron" string
// and TS's __importDefault interop wrapper sometimes breaks this with pnpm symlinks
const { app, BrowserWindow, nativeTheme, session, clipboard, Notification } = require('electron') as typeof import('electron');

/** The secret last copied through clipboard:write-secret, until it's wiped. */
let secretClipboard: { value: string; timer: ReturnType<typeof setTimeout> } | null = null;
app.on('will-quit', () => {
  // Electron 38+ made clipboard.readText()/writeText() async (modeled on the
  // W3C navigator.clipboard API); 'will-quit' can't await, so run it fire-and
  // -forget — a best-effort wipe on quit, same as before, just no longer
  // guaranteed to finish before the process actually exits.
  if (secretClipboard) {
    const value = secretClipboard.value;
    void clipboard.readText().then((t) => { if (t === value) return clipboard.clear(); }).catch(() => {});
  }
});

/* USB / HID vendor IDs we let the renderer enumerate. Hardware-wallet
   manufacturers only — never a blanket "allow all devices" handler. */
const LEDGER_VENDOR_ID  = 0x2c97;
const TREZOR_VENDOR_IDS = [0x534c, 0x1209]; // Trezor One / Trezor T (Trezor Co.)
const HW_VENDOR_IDS     = new Set([LEDGER_VENDOR_ID, ...TREZOR_VENDOR_IDS]);
const path = require('path') as typeof import('path');
import { startAutoUpdater } from './updater';
import * as signer from './signer';
import * as ledgerHid from './ledger-hid-bridge';
import { installDappBrowser } from './dapp-browser';
import { handleTrusted, lockToApp, openInBrowser } from './ipc-guard';

const SERVICE = 'thanos-wallet';

// keytar is a native module — load lazily so failure doesn't crash startup
let keytar: typeof import('keytar') | null = null;
try { keytar = require('keytar'); } catch (e) { console.warn('keytar unavailable:', e); }

const createWindow = () => {
  // "Thanos Wallet" on every platform, like the packaged app name
  // (electron-builder.yml productName) — the iOS app is "Thanos", so the two
  // are easy to tell apart.
  const win = new BrowserWindow({
    title: 'Thanos Wallet',
    width: 1280,
    height: 860,
    minWidth: 1100,
    minHeight: 720,
    // macOS: native window vibrancy under a translucent UI (Liquid Glass look,
    // paired with the html[data-platform=darwin] CSS in styles.css). Other
    // platforms keep the solid background.
    ...(process.platform === 'darwin'
      ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const, backgroundColor: '#00000000' }
      : { backgroundColor: '#080809' }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration:  false,
      sandbox:          true,
      preload: path.join(__dirname, 'preload.js'),
      // 1.1 UI scale-up applied at the Chromium level (NOT CSS `zoom`, which
      // desynced click hit-testing so buttons across the app stopped
      // registering). setZoomFactor below re-applies it on every load.
      zoomFactor: 1.1,
    }
  });
  // Keep that title fixed — the renderer's <title> must not replace it on
  // load/navigation.
  win.on('page-title-updated', (e) => { e.preventDefault(); });

  // The preload hands the signer + vault bridge to whatever this window
  // shows, so it must only ever show the app itself — see ipc-guard.ts.
  lockToApp(win);

  /* Hardware-wallet USB / HID transport — Electron denies device access
     by default. We allow Ledger / Trezor vendor IDs only so the
     renderer's @ledgerhq/hw-transport-webhid + @trezor/connect-web can
     enumerate the device. Other vendors stay denied. */
  const sess = win.webContents.session;

  /* CORS shims, in ONE listener on purpose.
     ──────────────────────────────────────────────────────────────────────
     Electron keeps only the LAST listener registered for a webRequest
     event on a session: a second onHeadersReceived call silently replaces
     the first, filters and all. This file used to call it once per host,
     so only the host registered last was ever shimmed and the others were
     dead code that looked right (verified in a packaged-equivalent run:
     with two listeners on different URL filters, only the second fires).
     Everything that needs a response header rewritten therefore goes in
     the table below, and this is the only place that may register it.

     Each entry says which hosts it covers and what the renderer may send.
     The origin is '*' throughout because this renderer's own origin is
     file:// in a packaged build, which no upstream will ever name, and
     none of these APIs authenticate with cookies — they use bearer tokens
     the renderer attaches deliberately, so a wildcard origin grants a
     drive-by page nothing it could not already request. */
  interface CorsRule {
    readonly urls: string[];
    readonly methods: string;
    readonly headers: string;
    /** Answer the browser's preflight ourselves — for upstreams that reject
     *  or ignore OPTIONS, where rewriting headers alone is not enough
     *  because the preflight's STATUS is what the browser checks. */
    readonly answerPreflight?: boolean;
  }

  const CORS_RULES: CorsRule[] = [
    /* The Lithosphere RPC nodes. Their preflight handling is broken
       upstream: OPTIONS to rpc.litho.ai / rpc-2 is answered by the
       Tendermint index page with no Access-Control-Allow-Origin, and
       Electron renderers enforce CORS exactly like a browser — so every
       ethers JSON-RPC POST (application/json => preflight required) was
       blocked before it left the app. This is why sends failed while
       receives (indexer-fed) worked. The web app solves the same problem
       with a same-origin Next proxy. */
    {
      urls: ['https://rpc.litho.ai/*', 'https://rpc-2.litho.ai/*', 'https://rpc-3.litho.ai/*'],
      methods: 'GET, POST, OPTIONS',
      headers: 'Content-Type, Accept, Origin',
      answerPreflight: true,
    },
    /* The Quantt API — different root cause than the RPC nodes (that is
       missing headers entirely; this is a header present but scoped too
       narrowly), same fix. packages/sdk-core's QuanttClient
       (src/renderer/quantt.ts wraps it) calls api.quantts.ai straight from
       this renderer. Quantt's own docs say the API replies with
       `access-control-allow-origin: https://thanos.fi` only; a packaged
       build's renderer origin is file://, not that, so every request
       (sign-in included) is network-successful but CORS-blocked from the JS
       that issued it. Bearer token, not cookies. */
    {
      urls: ['https://api.quantts.ai/*'],
      methods: 'GET, POST, PATCH, DELETE, OPTIONS',
      headers: 'Content-Type, Accept, Origin, Authorization',
    },
    /* Thanos MultiSig's indexer (Litho Vault): it answers same-origin
       requests only and sends no Access-Control-Allow-Origin, so this
       renderer's reads and gas-free approval POSTs were blocked. The web
       app proxies it through thanos.fi instead. Scoped to the indexer path
       (VITE_MULTISIG_INDEXER_URL in apps/desktop/.env.production). */
    {
      urls: ['https://lithovault.ai/indexer/*'],
      methods: 'GET, POST, OPTIONS',
      headers: 'Content-Type, Accept, Origin',
    },
    /* Ignite — prices AND trading. api.ignite.trade answers any origin's
       request but sends no Access-Control-Allow-Origin at all, so without
       this the Swap screen cannot read a single reply.

       The trading routes are included here and deliberately NOT proxied
       anywhere: Ignite decides what a caller may do from the CALLER'S IP,
       and a desktop renderer talks to it from the user's own machine, so
       the check reads the user. (The web app may only proxy the public
       market-data routes for exactly this reason — routing a trade through
       thanos.fi would answer a compliance question with our server's
       jurisdiction instead of the user's.)

       The session is a bearer token the renderer attaches per request, and
       answering the preflight is required: those requests carry
       Authorization and application/json, so the browser always sends
       OPTIONS first, and Ignite does not answer it. */
    {
      urls: ['https://api.ignite.trade/*'],
      methods: 'GET, POST, DELETE, OPTIONS',
      headers: 'Content-Type, Accept, Origin, Authorization',
      answerPreflight: true,
    },
  ];

  /** Does an Electron URL pattern ('https://host/path/*') cover this URL? */
  const matches = (pattern: string, url: string): boolean => {
    const i = pattern.indexOf('*');
    return i === -1 ? pattern === url : url.startsWith(pattern.slice(0, i));
  };

  sess.webRequest.onHeadersReceived(
    { urls: CORS_RULES.flatMap(r => r.urls) },
    (details, callback) => {
      const rule = CORS_RULES.find(r => r.urls.some(u => matches(u, details.url)));
      if (!rule) { callback({}); return; }

      const headers: Record<string, string | string[]> = { ...(details.responseHeaders ?? {}) };
      // Drop any existing variants (case differs per server) before injecting.
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase().startsWith('access-control-')) delete headers[k];
      }
      headers['Access-Control-Allow-Origin']  = ['*'];
      headers['Access-Control-Allow-Methods'] = [rule.methods];
      headers['Access-Control-Allow-Headers'] = [rule.headers];
      headers['Access-Control-Max-Age']       = ['600'];

      // A preflight the upstream refuses (404/405, or a 200 HTML page) fails
      // the request however good the headers are, because the browser checks
      // its status too. Where the rule says so, this answers it.
      if (rule.answerPreflight && details.method === 'OPTIONS') {
        callback({ responseHeaders: headers, statusLine: 'HTTP/1.1 204 No Content' });
        return;
      }
      callback({ responseHeaders: headers });
    },
  );

  sess.setPermissionRequestHandler((_wc, permission, callback) => {
    const p = String(permission);
    callback(p === 'hid' || p === 'usb');
  });
  sess.setDevicePermissionHandler(({ deviceType, device }) => {
    if (deviceType !== 'hid' && deviceType !== 'usb') return false;
    const vid = (device as { vendorId?: number }).vendorId;
    return typeof vid === 'number' && HW_VENDOR_IDS.has(vid);
  });
  sess.on('select-hid-device', (event, details, callback) => {
    event.preventDefault();
    // Auto-pick the first hardware-wallet device — there's only ever
    // one connected during a signing flow.
    const dev = details.deviceList.find((d) => typeof d.vendorId === 'number' && HW_VENDOR_IDS.has(d.vendorId));
    callback(dev ? dev.deviceId : undefined);
  });

  // app.isPackaged, not NODE_ENV: the latter is a plain environment variable
  // readable (and settable) in the signed, packaged binary, which would let
  // anyone with a shell on the machine point the wallet window — and the
  // IPC trust it carries (see ipc-guard.ts isAppUrl) — at a local dev server
  // they control (THN-04).
  if (!app.isPackaged) win.loadURL('http://localhost:5173');
  else win.loadFile(path.join(__dirname, 'index.html'));

  // Keep the 1.1 UI scale-up at the Chromium level (correct click hit-testing,
  // unlike CSS `zoom`). Re-applied on every load so HMR / navigation can't
  // reset it to 1.0.
  win.webContents.on('did-finish-load', () => { win.webContents.setZoomFactor(1.1); });

  // electron-updater starts polling once the renderer is mounted so the
  // banner UI is ready to receive `updater:event` IPC messages.
  startAutoUpdater(win);

  // In-app dApp browser — wires IPC handlers (`dapp:open`, `dapp:close`,
  // navigation, bounds) and manages a sandboxed WebContentsView over
  // the renderer area. Renderer-side chrome lives in DappBrowserOverlay.
  installDappBrowser(win);
};

app.whenReady().then(() => {
  // Register IPC handlers AFTER app is ready. Every handler below is
  // handleTrusted: only the wallet window's own document may call it.
  handleTrusted('vault:get',    (_e, key: string)               => keytar?.getPassword(SERVICE, key)    ?? null);
  handleTrusted('vault:set',    (_e, key: string, value: string) => keytar?.setPassword(SERVICE, key, value));
  handleTrusted('vault:remove', (_e, key: string)               => keytar?.deletePassword(SERVICE, key));

  // Open external links (Discover ecosystem apps) in the user's default
  // browser. Restricted to http/https so a compromised renderer can't
  // launch arbitrary protocols/handlers.
  handleTrusted('shell:openExternal', (_e, url: string) => {
    openInBrowser(String(url ?? ''));
  });

  // Clipboard via the main process — navigator.clipboard is blocked in the
  // packaged file:// renderer, so every Copy button needs this bridge.
  handleTrusted('clipboard:write', async (_e, text: string) => {
    await clipboard.writeText(String(text ?? ''));
    return { ok: true };
  });

  // A recovery phrase / private key (audit M-10): wiped again after 60 s —
  // only if the clipboard still holds it, so something the user copied since
  // is left alone — and on quit.
  handleTrusted('clipboard:write-secret', async (_e, text: string) => {
    const secret = String(text ?? '');
    await clipboard.writeText(secret);
    if (secretClipboard) clearTimeout(secretClipboard.timer);
    secretClipboard = {
      value: secret,
      timer: setTimeout(() => {
        void clipboard.readText().then((t) => { if (t === secret) return clipboard.clear(); }).catch(() => {});
        secretClipboard = null;
      }, 60_000),
    };
    return { ok: true };
  });

  // OS notification for wallet activity (WC requests, tx confirm/fail, bridge/
  // swap). Notification is a main-process API; the renderer calls it over IPC.
  handleTrusted('notify:show', (_e, title: string, body: string) => {
    try {
      if (Notification.isSupported()) new Notification({ title: String(title ?? ''), body: String(body ?? '') }).show();
    } catch { /* notifications unavailable / disabled */ }
    return { ok: true };
  });

  /* Main-process signer — keys never leave this process once `set-seed`
     has cached the seed in main memory. The renderer holds an "is
     unlocked" flag only; signing requests round-trip through IPC. */
  handleTrusted('signer:set-seed',    (_e, seed: string)            => { signer.setSeed(seed); });
  handleTrusted('signer:clear-seed',  ()                            => { signer.clearSeed(); });
  handleTrusted('signer:has-seed',    ()                            => signer.hasSeed());
  handleTrusted('signer:address',     (_e, hdPath: string)          => signer.deriveAddress(hdPath));
  handleTrusted('signer:send-tx',     (_e, hdPath: string, tx, chain) => signer.signAndBroadcast(hdPath, tx, chain));
  handleTrusted('signer:personal',    (_e, hdPath: string, msg)     => signer.signPersonalMessage(hdPath, msg));
  handleTrusted('signer:typed-data',  (_e, hdPath: string, payload) => signer.signTypedData(hdPath, payload));
  handleTrusted('signer:erc20-transfer', (_e, hdPath: string, args, chain) => signer.transferErc20(hdPath, args, chain));
  handleTrusted('signer:send-sol',    (_e, args)                    => signer.sendSolana(args));
  handleTrusted('signer:send-cosmos', (_e, args)                    => signer.sendCosmosTx(args));
  handleTrusted('signer:sol-address',    ()                         => signer.solanaAddress());
  handleTrusted('signer:cosmos-address', ()                         => signer.cosmosAddress());

  /* Native-HID Ledger bridge — used by the renderer as a fallback when
     WebHID is unavailable (typically Linux). Lazy-loaded so a missing
     @ledgerhq/hw-transport-node-hid-noevents dep just makes `available`
     return false; the wallet still works via WebHID on macOS/Windows. */
  handleTrusted('ledger-native:available',   ()                            => ledgerHid.isAvailable());
  handleTrusted('ledger-native:get-address', (_e, hdPath?: string)         => ledgerHid.getAddress(hdPath));
  handleTrusted('ledger-native:sign-evm-tx', (_e, hdPath: string, hex: string) => ledgerHid.signTransaction(hdPath, hex));

  nativeTheme.themeSource = 'system';
  createWindow();
});

app.on('window-all-closed', () => {
  // Clear the cached seed before quitting so it doesn't linger in a
  // background process on macOS where the app stays alive after window
  // close.
  signer.clearSeed();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  signer.clearSeed();
  // Close any cached node-hid transport so the device is released even
  // when Electron's macOS dock lingers after window close.
  ledgerHid.dispose().catch(() => { /* best-effort */ });
});
