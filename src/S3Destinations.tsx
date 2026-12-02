import { useState } from "react";
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  ListSubheader,
  MenuItem,
  Stack,
  TextField,
} from "@mui/material";
import { Add, Cloud, Delete } from "@mui/icons-material";
import { EMPTY_DESTINATION, S3_PRESETS, type S3Destination, cleanPrefix, s3native, s3uri, syncAwsRegion } from "./s3";

interface Props {
  destinations: S3Destination[];
  onChange: (d: S3Destination[]) => void;
}

type Form = Omit<S3Destination, "id"> & { id?: string; accessKey: string; secretKey: string };

/** Sidebar section: list, add, edit and test S3 destinations. */
export function S3Destinations({ destinations, onChange }: Props) {
  const [form, setForm] = useState<Form | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const openNew = () => {
    setStatus(null);
    setForm({ ...EMPTY_DESTINATION, accessKey: "", secretKey: "" });
  };
  const openEdit = (d: S3Destination) => {
    setStatus(null);
    setForm({ ...d, accessKey: "", secretKey: "" });
  };

  /** Save settings (and keys, if typed). Returns the saved destination. */
  const persist = async (f: Form): Promise<S3Destination> => {
    const { endpoint, region } = syncAwsRegion(f.endpoint.trim().replace(/\/+$/, ""), f.region?.trim() ?? "");
    const dest: S3Destination = {
      id: f.id ?? crypto.randomUUID(),
      name: f.name.trim() || f.bucket.trim(),
      endpoint,
      bucket: f.bucket.trim(),
      prefix: cleanPrefix(f.prefix),
      region: region || undefined,
    };
    if (!dest.endpoint.startsWith("https://")) throw new Error("Endpoint must start with https://");
    if (!dest.bucket) throw new Error("Bucket is required");
    if (f.accessKey || f.secretKey) {
      if (!f.accessKey || !f.secretKey) throw new Error("Enter both the access key and the secret key");
      await s3native.saveKeys(dest.id, f.accessKey.trim(), f.secretKey.trim());
    } else if (!(await s3native.hasKeys(dest.id))) {
      throw new Error("Enter the access key and secret key for this bucket");
    }
    onChange([...destinations.filter((x) => x.id !== dest.id), dest]);
    setForm((cur) => (cur ? { ...cur, id: dest.id, accessKey: "", secretKey: "" } : cur));
    return dest;
  };

  const run = async (test: boolean) => {
    if (!form) return;
    setBusy(true);
    setStatus(null);
    try {
      const dest = await persist(form);
      if (test) setStatus({ ok: true, text: await s3native.test(dest) });
      else setForm(null);
    } catch (e) {
      setStatus({ ok: false, text: String(e instanceof Error ? e.message : e) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (d: S3Destination) => {
    await s3native.deleteKeys(d.id).catch(() => {});
    onChange(destinations.filter((x) => x.id !== d.id));
  };

  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => (f ? { ...f, [k]: e.target.value } : f));

  return (
    <>
      <List
        dense
        subheader={
          <ListSubheader sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            S3 destinations
            <IconButton size="small" aria-label="Add S3 destination" onClick={openNew}>
              <Add fontSize="small" />
            </IconButton>
          </ListSubheader>
        }
      >
        {destinations.map((d) => (
          <ListItemButton
            key={d.id}
            onClick={() => openEdit(d)}
            sx={{ "& .del": { visibility: "hidden" }, "&:hover .del": { visibility: "visible" } }}
          >
            <ListItemIcon sx={{ minWidth: 32 }}>
              <Cloud fontSize="small" />
            </ListItemIcon>
            <ListItemText
              primary={d.name}
              secondary={s3uri(d)}
              secondaryTypographyProps={{ noWrap: true, fontSize: 11 }}
            />
            <IconButton
              className="del"
              size="small"
              aria-label={`Remove ${d.name}`}
              onClick={(e) => {
                e.stopPropagation();
                void remove(d);
              }}
            >
              <Delete fontSize="inherit" />
            </IconButton>
          </ListItemButton>
        ))}
      </List>

      <Dialog open={!!form} onClose={() => !busy && setForm(null)} maxWidth="sm" fullWidth>
        <DialogTitle>{form?.id ? "Edit S3 destination" : "Add S3 destination"}</DialogTitle>
        {form && (
          <DialogContent>
            <Stack spacing={2} mt={1}>
              <TextField
                select
                label="Provider"
                size="small"
                value={S3_PRESETS.findIndex((p) => p.endpoint && p.endpoint === form.endpoint) >= 0
                  ? S3_PRESETS.findIndex((p) => p.endpoint === form.endpoint)
                  : S3_PRESETS.length - 1}
                onChange={(e) => {
                  const p = S3_PRESETS[Number(e.target.value)];
                  setForm({ ...form, endpoint: p.endpoint, region: p.region ?? "" });
                }}
              >
                {S3_PRESETS.map((p, i) => (
                  <MenuItem key={p.label} value={i}>
                    {p.label}
                  </MenuItem>
                ))}
              </TextField>
              <Stack direction="row" spacing={2}>
                <TextField
                  label="Endpoint"
                  size="small"
                  fullWidth
                  placeholder="https://s3.example.org"
                  value={form.endpoint}
                  onChange={set("endpoint")}
                />
                <TextField
                  label="Region"
                  size="small"
                  sx={{ width: 170, flexShrink: 0 }}
                  placeholder="us-east-1"
                  value={form.region ?? ""}
                  onChange={set("region")}
                />
              </Stack>
              <Stack direction="row" spacing={2}>
                <TextField label="Bucket" size="small" fullWidth value={form.bucket} onChange={set("bucket")} />
                <TextField
                  label="Folder in bucket (optional)"
                  size="small"
                  fullWidth
                  placeholder="incoming/pelican"
                  value={form.prefix}
                  onChange={set("prefix")}
                />
              </Stack>
              <TextField label="Name (optional)" size="small" value={form.name} onChange={set("name")} placeholder={form.bucket || "My bucket"} />
              <TextField
                label="Access key"
                size="small"
                autoComplete="off"
                value={form.accessKey}
                onChange={set("accessKey")}
                placeholder={form.id ? "unchanged (saved in Keychain)" : ""}
              />
              <TextField
                label="Secret key"
                size="small"
                type="password"
                autoComplete="off"
                value={form.secretKey}
                onChange={set("secretKey")}
                placeholder={form.id ? "unchanged (saved in Keychain)" : ""}
                helperText="Keys are stored in the macOS Keychain, never in the app's files."
              />
              {status && <Alert severity={status.ok ? "success" : "error"}>{status.text}</Alert>}
            </Stack>
          </DialogContent>
        )}
        <DialogActions>
          <Button onClick={() => setForm(null)} disabled={busy}>
            Close
          </Button>
          <Button onClick={() => run(true)} disabled={busy}>
            Save &amp; test
          </Button>
          <Button variant="contained" onClick={() => run(false)} disabled={busy}>
            Save
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
