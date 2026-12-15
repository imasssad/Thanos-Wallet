/**
 * Web view of the Lithosphere ecosystem directory.
 *
 * The canonical data (names, URLs, colours, categories) is shared across
 * all clients in @thanos/sdk-core. Here we layer in web-specific icon
 * asset paths (public/images/tokens/*); anything without a curated icon
 * falls back to a letter avatar in the UI.
 */
import {
  ECOSYSTEM_HUB,
  ECOSYSTEM_APPS as BASE_APPS,
  type EcosystemApp as BaseEcosystemApp,
} from '@thanos/sdk-core';

export { ECOSYSTEM_HUB };

export interface EcosystemApp extends BaseEcosystemApp {
  /** Local icon (public/images/tokens/*) or remote URL; letter-avatar fallback. */
  icon?: string;
}

/** id → Discover APP-icon path (public/images/dapps/*), distinct from the
 *  coin/asset logos in /images/tokens/. Only ids with a curated app icon
 *  are listed; the rest fall back to a letter avatar. */
const WEB_ICONS: Record<string, string> = {
  agii:   '/images/dapps/agii.png',
  colle:  '/images/dapps/colle.png',
  furgpt: '/images/dapps/furgpt.png', // reuses the token logo as the app mark
  imagen: '/images/dapps/imagen.png', // sourced from imagen.network's official watermark
  ignite: '/images/dapps/ignite.png', // reuses the token logo
  magma:  '/images/dapps/magma.png',
  // Infrastructure + rewards — client app-icon pack (2026-06-16).
  'litho-deals':     '/images/dapps/litho-deals.png', // the double-struck 𝕃 mark
  lithoscan:         '/images/dapps/lithoscan.png',   // client-supplied 2026-09-11
  'litho-finance':   '/images/dapps/litho-finance.png', // client-supplied 2026-11-13
  // The rocket mark is the LAUNCH logo — it was on the casino row by mistake.
  'degens-launch':   '/images/dapps/degens-launch.png', // client-supplied 2026-11-24
  // Animated: the casino's mark is a GIF (client 2026-12-15). Mobile uses the
  // transparent PNG instead — see token-icons.ts.
  degens:            '/images/dapps/degens.gif',
  // The product's own brand mark, from the litho-vault repo (docs/brand).
  lithovault:        '/images/dapps/lithovault.png',
};

export const ECOSYSTEM_APPS: EcosystemApp[] = BASE_APPS.map(a => ({
  ...a,
  icon: WEB_ICONS[a.id],
}));
