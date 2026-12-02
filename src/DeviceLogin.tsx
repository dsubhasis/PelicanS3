import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Paper,
  Snackbar,
  Stack,
  Typography,
} from "@mui/material";
import { Logout, OpenInNew } from "@mui/icons-material";
import { listen } from "@tauri-apps/api/event";
import { PelicanClientContext, usePelicanClient } from "@pelicanplatform/hooks";
import { parseObjectUrl, resolveDataUrl, verifyToken } from "@pelicanplatform/web-client";
import { type DeviceStart, dropToken, injectToken, isDesktop, native } from "./pelican";

/**
 * Sits inside PelicanClientProvider and re-provides its context with device-flow login in
 * place of the browser redirect flow. The library's own Login buttons (AuthenticatedClient)
 * call `handleLogin` from context, so they get this flow without any changes to them.
 */
export function DeviceAuthBridge({ children, toolbar }: { children: ReactNode; toolbar?: ReactNode }) {
  const ctx = usePelicanClient();
  const { federation, namespace, setError } = ctx;
  const issuer = namespace?.oidcConfiguration?.issuer;
  const host = federation?.hostname;
  const prefix = namespace?.prefix;
  const hasToken = verifyToken(namespace?.token);

  const [pending, setPending] = useState<DeviceStart | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [download, setDownload] = useState<{ id: string; name: string; bytes: number; total?: number } | null>(null);
  const [downloadMsg, setDownloadMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isDesktop()) return;
    const off = listen<{ id: string; bytes: number; total?: number }>("download-progress", ({ payload }) =>
      setDownload((d) => (d && d.id === payload.id ? { ...d, bytes: payload.bytes, total: payload.total ?? undefined } : d))
    );
    return () => void off.then((f) => f());
  }, []);

  // Native download instead of web-client's WebKit path (in-memory blob that WKWebView can't save).
  const handleDownload = useCallback(
    async (objectUrl: string) => {
      if (!isDesktop() || !federation) return ctx.handleDownload(objectUrl);
      if (download) return;
      const { objectPath } = parseObjectUrl(objectUrl);
      const name = objectPath.split("/").filter(Boolean).pop() ?? "download";
      setDownload({ id: objectUrl, name, bytes: 0 });
      try {
        const url = await resolveDataUrl(federation, objectPath, "GET");
        const token = verifyToken(namespace?.token) ? namespace?.token?.value : undefined;
        const saved = await native.download(objectUrl, url, name, token);
        setDownloadMsg(`Saved ${saved.replace(/^.*\/Downloads\//, "Downloads/")}`);
      } catch (e) {
        setDownloadMsg(`Download failed: ${String(e)}`);
      } finally {
        setDownload(null);
      }
    },
    [ctx, federation, namespace, download]
  );

  const apply = useCallback(
    (jwt: string) => {
      if (!host || !prefix) throw new Error("namespace not resolved yet");
      injectToken(host, prefix, jwt);
    },
    [host, prefix]
  );

  const handleSilentLogin = useCallback(async (): Promise<boolean> => {
    if (!isDesktop() || !issuer) return false;
    try {
      const jwt = await native.refresh(issuer);
      if (!jwt) return false;
      apply(jwt);
      return true;
    } catch (e) {
      console.warn("silent login failed", e);
      return false;
    }
  }, [issuer, apply]);

  const handleLogin = useCallback(async () => {
    setLoginError(null);
    if (!isDesktop()) {
      setError("Login uses the device flow, which only runs in the Pelican desktop app.");
      return;
    }
    if (!issuer) {
      setError("This namespace does not advertise a token issuer to log in to.");
      return;
    }
    if (await handleSilentLogin()) return;
    let start: DeviceStart;
    try {
      start = await native.deviceStart(issuer);
    } catch (e) {
      setLoginError(String(e));
      return;
    }
    setPending(start);
    native.open(start.verification_uri_complete ?? start.verification_uri).catch(() => {});
    try {
      apply(await native.deviceWait(issuer, start));
    } catch (e) {
      if (String(e) !== "cancelled") setLoginError(String(e));
    } finally {
      setPending(null);
    }
  }, [issuer, apply, handleSilentLogin, setError]);

  const handleLogout = useCallback(async () => {
    if (issuer && isDesktop()) await native.logout(issuer).catch(() => {});
    if (host && prefix) dropToken(host, prefix);
  }, [issuer, host, prefix]);

  // Re-use a saved Keychain login once per issuer when we land on a namespace without a token.
  const triedSilent = useRef(new Set<string>());
  useEffect(() => {
    if (!issuer || hasToken || triedSilent.current.has(issuer)) return;
    triedSilent.current.add(issuer);
    void handleSilentLogin();
  }, [issuer, hasToken, handleSilentLogin]);

  const value = useMemo(
    () => ({ ...ctx, handleLogin, handleSilentLogin, refreshAuthorization: handleSilentLogin, handleDownload }),
    [ctx, handleLogin, handleSilentLogin, handleDownload]
  );

  const claims = namespace?.token;
  return (
    <PelicanClientContext.Provider value={value}>
      {/* Logged out, the library's own Login button (wired to handleLogin above) is shown. */}
      <Stack direction="row" spacing={1} alignItems="center" mb={1} minHeight={32}>
        {toolbar}
        <Box flexGrow={1} />
        {issuer && hasToken && claims && (
          <>
            <Chip
              size="small"
              color="success"
              variant="outlined"
              label={`Signed in as ${claims.sub} · until ${new Date(claims.exp * 1000).toLocaleTimeString()}`}
            />
            <Button size="small" startIcon={<Logout />} onClick={handleLogout}>
              Log out
            </Button>
          </>
        )}
      </Stack>
      {loginError && (
        <Alert severity="error" onClose={() => setLoginError(null)} sx={{ mb: 1 }}>
          {loginError}
        </Alert>
      )}
      {children}
      {download && (
        <Paper elevation={6} sx={{ position: "fixed", right: 24, bottom: 24, width: 320, p: 2, zIndex: 1400 }}>
          <Typography variant="body2" noWrap gutterBottom>
            Downloading {download.name}
          </Typography>
          <LinearProgress
            variant={download.total ? "determinate" : "indeterminate"}
            value={download.total ? (100 * download.bytes) / download.total : undefined}
          />
          <Typography variant="caption" color="text.secondary">
            {(download.bytes / 1e6).toFixed(1)} MB{download.total ? ` of ${(download.total / 1e6).toFixed(1)} MB` : ""}
          </Typography>
        </Paper>
      )}
      <Snackbar
        open={!!downloadMsg}
        autoHideDuration={6000}
        onClose={() => setDownloadMsg(null)}
        message={downloadMsg}
        anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
      />
      <Dialog open={!!pending} maxWidth="xs" fullWidth>
        <DialogTitle>Approve this login</DialogTitle>
        <DialogContent>
          <Typography variant="body2" color="text.secondary" gutterBottom>
            Your browser opened the issuer&apos;s approval page. Sign in there and confirm this code:
          </Typography>
          <Box my={2} textAlign="center">
            <Typography variant="h4" fontFamily="monospace" letterSpacing={2}>
              {pending?.user_code}
            </Typography>
          </Box>
          <Stack direction="row" spacing={1} alignItems="center" justifyContent="center">
            <CircularProgress size={16} />
            <Typography variant="body2" color="text.secondary">
              Waiting for approval…
            </Typography>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button
            startIcon={<OpenInNew />}
            onClick={() => pending && native.open(pending.verification_uri_complete ?? pending.verification_uri)}
          >
            Open again
          </Button>
          <Button onClick={() => pending && native.deviceCancel(pending.device_code)}>Cancel</Button>
        </DialogActions>
      </Dialog>
    </PelicanClientContext.Provider>
  );
}
