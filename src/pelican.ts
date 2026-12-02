// Glue between the native shell (device-flow login, Keychain) and @pelicanplatform/web-client.
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";

/** Ask for everything; the issuer narrows it to what its authorization templates allow. */
export const LOGIN_SCOPE = "openid offline_access wlcg storage.read:/ storage.create:/ storage.modify:/";

/** sessionStorage key web-client's PelicanClientProvider keeps federations (and tokens) under. */
const FEDERATIONS_KEY = "pelican-wc-federations";

export const isDesktop = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
}

export const native = {
  deviceStart: (issuer: string) => invoke<DeviceStart>("device_start", { issuer, scope: LOGIN_SCOPE }),
  deviceWait: (issuer: string, start: DeviceStart) =>
    invoke<string>("device_wait", {
      issuer,
      deviceCode: start.device_code,
      interval: start.interval ?? null,
      expiresIn: start.expires_in,
    }),
  deviceCancel: (deviceCode: string) => invoke<void>("device_cancel", { deviceCode }),
  refresh: (issuer: string) => invoke<string | null>("refresh_login", { issuer }),
  logout: (issuer: string) => invoke<void>("logout", { issuer }),
  /** Streams to ~/Downloads natively; resolves with the saved path. */
  download: (id: string, url: string, filename: string, token?: string) =>
    invoke<string>("download_object", { id, url, filename, token: token ?? null }),
  open: (url: string) => openUrl(url),
};

export interface Claims {
  iss: string;
  sub: string;
  aud: string;
  exp: number;
  iat: number;
  scope: string;
}

export function decodeJwt(jwt: string): Claims {
  const payload = jwt.split(".")[1];
  if (!payload) throw new Error("not a JWT");
  const b64 = payload.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(payload.length / 4) * 4, "=");
  const json = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  return JSON.parse(json) as Claims;
}

type Store = Record<string, { namespaces: Record<string, Record<string, unknown>> } & Record<string, unknown>>;

function updateStore(mutate: (store: Store) => void) {
  let store: Store = {};
  try {
    store = JSON.parse(sessionStorage.getItem(FEDERATIONS_KEY) ?? "{}") as Store;
  } catch {
    store = {};
  }
  mutate(store);
  sessionStorage.setItem(FEDERATIONS_KEY, JSON.stringify(store));
  // useSessionStorage listens for this to re-read the key, so the provider picks it up live.
  window.dispatchEvent(new StorageEvent("session-storage", { key: FEDERATIONS_KEY }));
}

/**
 * Hand an access token to web-client. On WebKit (no service worker) the provider is
 * "page-authoritative": a namespace's `token.value` is sent as `Authorization: Bearer`.
 */
export function injectToken(federationHost: string, namespacePrefix: string, jwt: string) {
  const claims = decodeJwt(jwt);
  updateStore((store) => {
    const fed = store[federationHost];
    if (!fed) throw new Error(`federation ${federationHost} not loaded yet`);
    fed.namespaces = fed.namespaces ?? {};
    fed.namespaces[namespacePrefix] = {
      ...fed.namespaces[namespacePrefix],
      prefix: namespacePrefix,
      token: { ...claims, value: jwt },
    };
  });
}

export function dropToken(federationHost: string, namespacePrefix: string) {
  updateStore((store) => {
    const ns = store[federationHost]?.namespaces?.[namespacePrefix];
    if (ns) delete ns.token;
  });
}

/** `osdf:///ndp/public` -> `pelican://osg-htc.org/ndp/public`; pelican:// passes through. */
export function normalizeObjectUrl(input: string): string {
  const s = input.trim();
  if (s.startsWith("osdf://")) {
    const path = s.replace(/^osdf:\/\/[^/]*/, "");
    return `pelican://osg-htc.org${path.startsWith("/") ? path : `/${path}`}`.replace(/\/+$/, "");
  }
  if (s.startsWith("pelican://")) return s.replace(/\/+$/, "");
  throw new Error("Use an osdf:/// or pelican:// URL");
}
