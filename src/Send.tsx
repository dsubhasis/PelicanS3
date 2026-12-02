import { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  InputLabel,
  LinearProgress,
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
  MenuItem,
  Select,
  Stack,
  Typography,
} from "@mui/material";
import { Folder, InsertDriveFile, Send as SendIcon } from "@mui/icons-material";
import { listen } from "@tauri-apps/api/event";
import { usePelicanClient } from "@pelicanplatform/hooks";
import { type ObjectList, parseObjectUrl, resolveDataUrl, verifyToken } from "@pelicanplatform/web-client";
import { type S3Destination, cleanPrefix, s3native, s3uri } from "./s3";

const fmt = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} KB` : `${n} B`;
const trimSlash = (p: string) => p.replace(/\/+$/, "");
const baseName = (p: string) => trimSlash(p).split("/").pop() ?? "";

interface Job {
  href: string;
  size: number;
  /** Path relative to the folder being sent. */
  rel: string;
}
type Phase = "pick" | "listing" | "running" | "done";

/** "Send to…" button + dialog: copy the open folder (or picked items) to an S3 destination. */
export function Send({ destinations }: { destinations: S3Destination[] }) {
  const { objectUrl, federation, namespace, getObjectList } = usePelicanClient();
  const [open, setOpen] = useState(false);
  const [targetKey, setTargetKey] = useState("");
  const [items, setItems] = useState<ObjectList[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [phase, setPhase] = useState<Phase>("pick");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [current, setCurrent] = useState<{ index: number; bytes: number; total?: number } | null>(null);
  const [doneBytes, setDoneBytes] = useState(0);
  const [errors, setErrors] = useState<string[]>([]);
  const stop = useRef(false);
  const runId = useRef("");

  const target = destinations.find((d) => d.id === targetKey) ?? destinations[0];
  const folderPath = useMemo(() => {
    try {
      return trimSlash(parseObjectUrl(objectUrl).objectPath);
    } catch {
      return "";
    }
  }, [objectUrl]);
  const folderName = baseName(folderPath);
  const host = federation?.hostname;

  useEffect(() => {
    const off = listen<{ id: string; bytes: number; total?: number }>("transfer-progress", ({ payload }) => {
      if (!payload.id.startsWith(runId.current + ":")) return;
      setCurrent((c) => (c ? { ...c, bytes: payload.bytes, total: payload.total ?? c.total } : c));
    });
    return () => void off.then((f) => f());
  }, []);

  const openDialog = async () => {
    setOpen(true);
    setPhase("pick");
    setErrors([]);
    setJobs([]);
    setCurrent(null);
    setDoneBytes(0);
    if (!targetKey && destinations[0]) setTargetKey(destinations[0].id);
    try {
      const list = (await getObjectList(objectUrl, true)).filter((o) => trimSlash(o.href) !== folderPath);
      setItems(list);
      setSelected(new Set(list.map((o) => o.href)));
    } catch (e) {
      setErrors([String(e)]);
      setItems([]);
    }
  };

  const collect = async (): Promise<Job[]> => {
    const out: Job[] = [];
    const walk = async (obj: ObjectList) => {
      if (stop.current) return;
      const href = trimSlash(obj.href);
      if (!obj.iscollection) {
        out.push({ href, size: obj.getcontentlength || 0, rel: href.slice(folderPath.length + 1) });
        return;
      }
      const children = (await getObjectList(`pelican://${host}${href}`, true)).filter((c) => trimSlash(c.href) !== href);
      for (const c of children) await walk(c);
    };
    for (const o of items.filter((i) => selected.has(i.href))) await walk(o);
    return out;
  };

  const pelicanToken = () => (verifyToken(namespace?.token) ? namespace?.token?.value : undefined);

  const start = async () => {
    if (!target || !federation) return;
    stop.current = false;
    runId.current = crypto.randomUUID();
    setErrors([]);
    setPhase("listing");
    let list: Job[];
    try {
      list = await collect();
    } catch (e) {
      setErrors([`Listing failed: ${String(e)}`]);
      setPhase("done");
      return;
    }
    setJobs(list);
    setPhase("running");

    const run = runId.current;
    let bytesSoFar = 0;

    for (let i = 0; i < list.length && !stop.current; i++) {
      const job = list[i];
      setCurrent({ index: i, bytes: 0, total: job.size || undefined });
      try {
        const src = await resolveDataUrl(federation, job.href, "GET");
        const id = `${run}:${i}`;
        const key = [cleanPrefix(target.prefix), folderName, job.rel].filter(Boolean).join("/");
        bytesSoFar += await s3native.transfer(id, src, pelicanToken(), target, key);
        setDoneBytes(bytesSoFar);
      } catch (e) {
        if (String(e) === "cancelled") break;
        setErrors((errs) => [...errs, `${job.href}: ${String(e)}`]);
      }
    }
    setCurrent(null);
    setPhase("done");
  };

  const cancel = () => {
    stop.current = true;
    if (current) void s3native.cancel(`${runId.current}:${current.index}`);
  };

  if (!destinations.length || !federation) return null;

  const totalBytes = jobs.reduce((s, j) => s + j.size, 0);
  const overall = totalBytes ? (100 * (doneBytes + (current?.bytes ?? 0))) / totalBytes : 0;
  const allChecked = items.length > 0 && selected.size === items.length;

  return (
    <>
      <Button size="small" variant="outlined" startIcon={<SendIcon />} onClick={openDialog}>
        Send to…
      </Button>
      <Dialog open={open} onClose={() => !["running", "listing"].includes(phase) && setOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle>Send {folderName || "folder"}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} mt={1}>
            <FormControl size="small" fullWidth disabled={phase !== "pick"}>
              <InputLabel>Destination</InputLabel>
              <Select label="Destination" value={target?.id ?? ""} onChange={(e) => setTargetKey(e.target.value)}>
                {destinations.map((d) => (
                  <MenuItem key={d.id} value={d.id}>
                    {d.name} — {s3uri(d)}
                  </MenuItem>
                ))}
              </Select>
            </FormControl>
            {target && (
              <Typography variant="body2" color="text.secondary">
                <b>{folderPath || "/"}</b> → <b>{s3uri(target, folderName)}/</b>
                <br />
                Subfolders are copied recursively and keep their layout. Files with the same name are overwritten.
              </Typography>
            )}

            {phase === "pick" && (
              <Box border={1} borderColor="divider" borderRadius={1} maxHeight={300} overflow="auto">
                <List dense disablePadding>
                  <ListItem
                    dense
                    onClick={() => setSelected(allChecked ? new Set() : new Set(items.map((i) => i.href)))}
                    sx={{ cursor: "pointer", borderBottom: 1, borderColor: "divider" }}
                  >
                    <Checkbox size="small" edge="start" checked={allChecked} indeterminate={selected.size > 0 && !allChecked} />
                    <ListItemText primary={`${selected.size} of ${items.length} selected`} />
                  </ListItem>
                  {items.map((o) => (
                    <ListItem
                      key={o.href}
                      dense
                      sx={{ cursor: "pointer" }}
                      onClick={() =>
                        setSelected((s) => {
                          const n = new Set(s);
                          if (n.has(o.href)) n.delete(o.href);
                          else n.add(o.href);
                          return n;
                        })
                      }
                    >
                      <Checkbox size="small" edge="start" checked={selected.has(o.href)} />
                      <ListItemIcon sx={{ minWidth: 30 }}>
                        {o.iscollection ? <Folder fontSize="small" /> : <InsertDriveFile fontSize="small" />}
                      </ListItemIcon>
                      <ListItemText primary={baseName(o.href)} secondary={o.iscollection ? "folder (recursive)" : fmt(o.getcontentlength || 0)} />
                    </ListItem>
                  ))}
                </List>
              </Box>
            )}

            {phase === "listing" && (
              <Box>
                <Typography variant="body2" gutterBottom>
                  Listing selected folders…
                </Typography>
                <LinearProgress />
              </Box>
            )}

            {(phase === "running" || phase === "done") && jobs.length > 0 && (
              <Box>
                <Typography variant="body2" gutterBottom>
                  {phase === "running"
                    ? `Copying file ${(current?.index ?? 0) + 1} of ${jobs.length}: ${baseName(jobs[current?.index ?? 0]?.href ?? "")}`
                    : `Finished: ${jobs.length - errors.length} of ${jobs.length} files, ${fmt(doneBytes)}${stop.current ? " (stopped)" : ""}`}
                </Typography>
                <LinearProgress variant="determinate" value={phase === "done" && !errors.length && !stop.current ? 100 : overall} />
                <Typography variant="caption" color="text.secondary">
                  {fmt(doneBytes + (current?.bytes ?? 0))} of {fmt(totalBytes)}
                </Typography>
              </Box>
            )}

            {errors.length > 0 && (
              <Alert severity="error" sx={{ maxHeight: 160, overflow: "auto", whiteSpace: "pre-wrap" }}>
                {errors.join("\n")}
              </Alert>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          {phase === "pick" && (
            <>
              <Button onClick={() => setOpen(false)}>Close</Button>
              <Button variant="contained" startIcon={<SendIcon />} disabled={!selected.size || !target} onClick={start}>
                Send {selected.size} item{selected.size === 1 ? "" : "s"}
              </Button>
            </>
          )}
          {(phase === "running" || phase === "listing") && <Button onClick={cancel}>Stop</Button>}
          {phase === "done" && <Button onClick={() => setOpen(false)}>Close</Button>}
        </DialogActions>
      </Dialog>
    </>
  );
}
