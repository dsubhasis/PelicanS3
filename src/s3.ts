import { invoke } from "@tauri-apps/api/core";

/** Non-secret settings, kept in localStorage. The access/secret keys live in the Keychain. */
export interface S3Destination {
  id: string;
  name: string;
  endpoint: string;
  bucket: string;
  /** Key prefix inside the bucket, without leading/trailing slashes (e.g. "bronze"). */
  prefix: string;
  region?: string;
}

/** Endpoint presets for the add form. Any S3-compatible service works via "Other". */
export interface S3Preset {
  label: string;
  endpoint: string;
  region?: string;
}
export const S3_PRESETS: S3Preset[] = [
  { label: "Amazon S3", endpoint: "https://s3.us-east-1.amazonaws.com", region: "us-east-1" },
  { label: "NRP Nautilus · s3-west", endpoint: "https://s3-west.nrp-nautilus.io" },
  { label: "NRP Nautilus · s3-central", endpoint: "https://s3-central.nrp-nautilus.io" },
  { label: "NRP Nautilus · s3-east", endpoint: "https://s3-east.nrp-nautilus.io" },
  { label: "Other S3-compatible (MinIO, Ceph, Wasabi, R2…)", endpoint: "" },
];

const AWS = /^https:\/\/s3[.-]([a-z0-9-]+)\.amazonaws\.com$/;
/** AWS signs per region: keep the endpoint and region in step when one of them is AWS-shaped. */
export function syncAwsRegion(endpoint: string, region: string): { endpoint: string; region: string } {
  const m = endpoint.match(AWS);
  if (!m) return { endpoint, region };
  if (region && region !== m[1]) return { endpoint: `https://s3.${region}.amazonaws.com`, region };
  return { endpoint, region: m[1] };
}

export const EMPTY_DESTINATION: Omit<S3Destination, "id"> = { name: "", endpoint: "", bucket: "", prefix: "", region: "" };

const KEY = "pelican-mac-s3-destinations";

export function loadDestinations(): S3Destination[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as S3Destination[];
  } catch {
    return [];
  }
}

export function saveDestinations(d: S3Destination[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(d));
  } catch {}
}

export const cleanPrefix = (p: string) => p.trim().replace(/^\/+|\/+$/g, "");

export const s3uri = (d: S3Destination, key = "") =>
  `s3://${d.bucket}/${[cleanPrefix(d.prefix), key].filter(Boolean).join("/")}`;

const destArg = (d: S3Destination) => ({ id: d.id, endpoint: d.endpoint, bucket: d.bucket, region: d.region ?? null });

export const s3native = {
  saveKeys: (destId: string, accessKey: string, secretKey: string) =>
    invoke<void>("s3_save_keys", { destId, accessKey, secretKey }),
  hasKeys: (destId: string) => invoke<boolean>("s3_has_keys", { destId }),
  deleteKeys: (destId: string) => invoke<void>("s3_delete_keys", { destId }),
  test: (d: S3Destination) => invoke<string>("s3_test", { dest: destArg(d), prefix: cleanPrefix(d.prefix) }),
  transfer: (id: string, srcUrl: string, token: string | undefined, d: S3Destination, key: string) =>
    invoke<number>("transfer_to_s3", { id, srcUrl, token: token ?? null, dest: destArg(d), key }),
  cancel: (id: string) => invoke<void>("transfer_cancel", { id }),
};
